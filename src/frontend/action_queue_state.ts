/**
 * The queue of actions waiting to be sent, and the decisions about it: what may
 * be sent now, what is held up, what an Undo takes with it, and what a failure
 * means. action_queue holds the state and does the sending and saving.
 */
import {z} from 'zod';

import {isInInbox} from '../shared/labels.js';
import type {Mailbox} from '../shared/mailbox.js';
import {ACCOUNT_MISMATCH_CODE, GOOGLE_AUTH_MISCONFIGURED_CODE, GOOGLE_REAUTH_REQUIRED_CODE, RETRY_LATER_CODES} from '../shared/api_error_codes.js';
import {isUnreachable} from './api.js';
import {OfflineError} from './connection.js';
import {bundleIdsOf, keysOf, operationSchema, outcomeSchema, reverseOf, threadIdsOf, type Operation, type Outcome, type Target} from './action_operations.js';

const progressSchema = z.discriminatedUnion('kind', [
	/** Never attempted, so Undo can simply drop it. */
	z.object({kind: z.literal('waiting')}),
	/** A request was made whose outcome isn't known to have succeeded. */
	z.object({kind: z.literal('attempted')}),
	z.object({kind: z.literal('sent'), sentAt: z.number(), outcome: outcomeSchema}),
	/** Undone before being attempted; about to be deleted. */
	z.object({kind: z.literal('cancelled')}),
]);

export type Progress = z.infer<typeof progressSchema>;

export const queuedActionSchema = z.object({
	id: z.string(),
	/** Whose it is; it is only sent while that account is connected. */
	account: z.string().nullable(),
	madeAt: z.number(),
	/**
	 * A Lamport clock, which orders the actions however the wall clock is set:
	 * one more than the highest seen, in this tab or saved by another.
	 */
	seq: z.number(),
	operation: operationSchema,
	/** For the user, e.g. 'Archive "Lunch on Friday"'. */
	description: z.string(),
	progress: progressSchema,
	/** Answers of 500, which are given up on after MAX_SERVER_FAILURES. */
	serverFailures: z.number(),
	lastError: z.string().nullable(),
	/** The user was told it will be sent later, so its sending is news. */
	deferred: z.boolean(),
	/** A reverse of it has been queued. */
	undone: z.boolean(),
	/** The id of the action this one undoes. */
	reverses: z.string().nullable(),
	/** The id of the bundle removal this one sends again for the threads that failed. */
	retryOf: z.string().nullable(),
});

export type QueuedAction = z.infer<typeof queuedActionSchema>;

/** Why an action can't be sent for now. */
export type WaitReason = 'offline' | 'sign-in' | 'unconfirmed' | 'later';

export interface Entry {
	readonly action: QueuedAction;
	/** Whether it is on the device. */
	readonly saved: 'saving' | 'saved' | 'unsaved';
	readonly sending: boolean;
	/** Failed attempts, for the backoff. */
	readonly attempts: number;
	readonly hold: {readonly until: number; readonly why: WaitReason} | null;
	/** The list has been told that it isn't being sent. */
	readonly listWaiting: boolean;
}

export interface QueueState {
	/** In the order made. */
	readonly entries: readonly Entry[];
	/** Those that left the queue but can still be undone, by id. */
	readonly retired: ReadonlyMap<string, QueuedAction>;
}

export interface Sender {
	readonly address: string | null;
	readonly status: 'confirmed' | 'expired' | 'unconfirmed';
}

export interface SendContext {
	readonly account: Sender;
	readonly isOffline: boolean;
	readonly now: number;
}

export const MAX_CONCURRENT_SENDS = 4;
export const MAX_SERVER_FAILURES = 5;
export const RETRY_BASE_DELAY_MS = 5_000;
export const RETRY_MAX_DELAY_MS = 5 * 60_000;

export function retryDelayMs(attempts: number): number {
	return Math.min(RETRY_BASE_DELAY_MS * 2 ** Math.max(0, attempts - 1), RETRY_MAX_DELAY_MS);
}

export function isUnsent(action: QueuedAction): boolean {
	return action.progress.kind === 'waiting' || action.progress.kind === 'attempted';
}

export function isNeverAttempted(entry: Entry): boolean {
	return entry.action.progress.kind === 'waiting' && !entry.sending;
}

/** The order made; two tabs may tie on seq. */
export function compareActions(a: QueuedAction, b: QueuedAction): number {
	return a.seq - b.seq || a.madeAt - b.madeAt || a.id.localeCompare(b.id);
}

/** No hold is longer than RETRY_MAX_DELAY_MS, so one that seems to be comes from a clock set back. */
export function isHolding(until: number, now: number): boolean {
	return until > now && until - now <= RETRY_MAX_DELAY_MS;
}

export function entryOf(state: QueueState, id: string): Entry | undefined {
	return state.entries.find((entry) => entry.action.id === id);
}

export function withEntry(state: QueueState, entry: Entry): QueueState {
	return {...state, entries: [...state.entries.filter((other) => other.action.id !== entry.action.id), entry].sort((a, b) => compareActions(a.action, b.action))};
}

/** The state with these actions' seq replaced, kept in order. */
export function renumbered(state: QueueState, seqOf: (action: QueuedAction) => number): QueueState {
	const renumber = (action: QueuedAction): QueuedAction => ({...action, seq: seqOf(action)});
	return {
		entries: state.entries.map((entry) => ({...entry, action: renumber(entry.action)})).sort((a, b) => compareActions(a.action, b.action)),
		retired: new Map([...state.retired].map(([id, action]) => [id, renumber(action)])),
	};
}

/** The queued reverses that sort before what they reverse, which two tabs' numbering can cause. */
export function misorderedReverses(state: QueueState): {readonly id: string; readonly seq: number}[] {
	return state.entries.flatMap(({action}) => {
		const source = action.reverses === null ? undefined : actionOf(state, action.reverses);
		return source !== undefined && compareActions(action, source) < 0 ? [{id: action.id, seq: source.seq + 1}] : [];
	});
}

export function withoutEntry(state: QueueState, id: string): QueueState {
	return {...state, entries: state.entries.filter((entry) => entry.action.id !== id)};
}

export function changedEntry(state: QueueState, id: string, change: (entry: Entry) => Entry): QueueState {
	return {...state, entries: state.entries.map((entry) => (entry.action.id === id ? change(entry) : entry))};
}

/** The action, whether it is still queued or retired. */
export function actionOf(state: QueueState, id: string): QueuedAction | undefined {
	return entryOf(state, id)?.action ?? state.retired.get(id);
}

/** Takes the actions out of the queue, keeping them for Undo. */
export function retireActions(state: QueueState, actions: readonly QueuedAction[]): QueueState {
	const ids = new Set(actions.map((action) => action.id));
	return {
		entries: state.entries.filter((entry) => !ids.has(entry.action.id)),
		retired: new Map([...state.retired, ...actions.map((action) => [action.id, action] as const)]),
	};
}

export function markUndone(state: QueueState, id: string, undone: boolean): QueueState {
	const marked = changedEntry(state, id, (entry) => ({...entry, action: {...entry.action, undone}}));
	const gone = state.retired.get(id);
	return gone === undefined ? marked : {...marked, retired: new Map(state.retired).set(id, {...gone, undone})};
}

function globalWait({account, isOffline}: SendContext): WaitReason | null {
	if (isOffline) {
		return 'offline';
	}
	return account.status === 'confirmed' ? null : account.status === 'expired' ? 'sign-in' : 'unconfirmed';
}

/**
 * The entries to start sending now: each only once all earlier unsent ones that
 * share a key with it have gone.
 */
export function sendable(state: QueueState, context: SendContext): Entry[] {
	if (globalWait(context) !== null) {
		return [];
	}
	const blocked = new Set<string>();
	const free = MAX_CONCURRENT_SENDS - state.entries.filter((entry) => entry.sending).length;
	const chosen: Entry[] = [];
	for (const entry of state.entries) {
		if (!isUnsent(entry.action)) {
			continue;
		}
		const keys = keysOf(entry.action.operation);
		const isHeld = entry.hold !== null && isHolding(entry.hold.until, context.now);
		if (chosen.length < free && !entry.sending && !isHeld && entry.action.account === context.account.address && !keys.some((key) => blocked.has(key))) {
			chosen.push(entry);
		}
		keys.forEach((key) => blocked.add(key));
	}
	return chosen;
}

/** Why each unsent entry that can't be on its way can't be, by id. */
export function stalled(state: QueueState, context: SendContext): ReadonlyMap<string, WaitReason> {
	const everyone = globalWait(context);
	const reasons = new Map<string, WaitReason>();
	const byKey = new Map<string, WaitReason>();
	for (const entry of state.entries) {
		if (!isUnsent(entry.action) || entry.sending) {
			continue;
		}
		const keys = keysOf(entry.action.operation);
		const why = everyone
			?? keys.map((key) => byKey.get(key)).find((reason) => reason !== undefined)
			?? (entry.hold !== null && isHolding(entry.hold.until, context.now) ? entry.hold.why : undefined);
		if (why !== undefined) {
			reasons.set(entry.action.id, why);
			keys.forEach((key) => byKey.set(key, why));
		}
	}
	return reasons;
}

/** Whether `later` would no longer make sense were `removed` never to happen. */
function dependsOn(later: QueuedAction, removed: QueuedAction): boolean {
	if (later.reverses === removed.id) {
		return true;
	}
	const gone = removed.operation;
	if (gone.type === 'createBundle') {
		return bundleIdsOf(later.operation).includes(gone.bundleId);
	}
	// The threads would still be in their bundle, so couldn't be bundled anew.
	return gone.type === 'ungroup'
		&& (later.operation.type === 'createBundle' || later.operation.type === 'editBundle')
		&& threadIdsOf(later.operation).some((id) => gone.threadIds.includes(id));
}

export interface LatestAction {
	readonly id: string;
	readonly operation: Operation;
	readonly madeAt: number;
}

/** The newest action on a thread or bundle (see keysOf) that hasn't been undone. */
export function latestActionOn(state: QueueState, key: string): LatestAction | null {
	const latest = [...state.entries.map((entry) => entry.action), ...state.retired.values()]
		.filter((action) => !action.undone && action.progress.kind !== 'cancelled' && keysOf(action.operation).includes(key))
		.sort(compareActions)
		.at(-1);
	return latest === undefined ? null : {id: latest.id, operation: latest.operation, madeAt: latest.madeAt};
}

/** Two taps on Later this close are one. */
const REPEATED_HIDE_MS = 2_000;

/**
 * Whether the mailbox as shown already is as the operation would make it, so
 * that doing it again right after the same one would be a repeated tap.
 */
export function isShownDone(operation: Target, mailbox: Mailbox, latest: LatestAction, now: number): boolean {
	const thread = 'threadId' in operation ? mailbox.threads.find((one) => one.threadId === operation.threadId) : undefined;
	const isBundleGone = 'bundleId' in operation && !mailbox.bundles.some((bundle) => bundle.bundleId === operation.bundleId);
	const previous = latest.operation;
	switch (operation.type) {
		case 'archive':
		case 'trash':
		case 'spam':
			return previous.type === operation.type && (thread === undefined || !isInInbox(thread));
		case 'move':
			return previous.type === 'move' && previous.labelId === operation.labelId && (thread === undefined || !isInInbox(thread));
		case 'noReplyNeeded':
			return previous.type === operation.type && (thread === undefined || thread.followUp.kind === 'untracked');
		case 'notARealReply':
			return previous.type === operation.type && (thread === undefined || thread.followUp.kind !== 'replied');
		case 'hide':
		case 'hideBundle':
			// A hidden thread can show again with its hide-until unchanged, so only time tells.
			// Negative once the clock is set back.
			return previous.type === operation.type && now >= latest.madeAt && now - latest.madeAt < REPEATED_HIDE_MS;
		case 'archiveBundle':
		case 'ungroup':
			return previous.type === operation.type && isBundleGone;
		case 'labelBundle':
			return previous.type === 'labelBundle' && previous.labelId === operation.labelId && isBundleGone;
		default:
			return false;
	}
}

export interface UndoPlan {
	/** Never attempted, so dropped with nothing sent: the action itself, and those that depend on it. */
	readonly remove: readonly Entry[];
	/** May have reached the server, so their reverses are to be queued. */
	readonly reverse: readonly QueuedAction[];
}

/** How to undo the action; null if it can't be. */
export function undoPlan(state: QueueState, id: string): UndoPlan | null {
	const target = actionOf(state, id);
	if (target === undefined || target.undone || target.progress.kind === 'cancelled') {
		return null;
	}
	const retries = state.entries.filter((entry) => entry.action.retryOf === id).map((entry) => entry.action);
	const group = [target, ...[...state.retired.values()].filter((action) => action.retryOf === id), ...retries];
	const dropped: Entry[] = [];
	const reverse: QueuedAction[] = [];
	for (const action of group) {
		const entry = entryOf(state, action.id);
		if (entry !== undefined && isNeverAttempted(entry)) {
			dropped.push(entry);
		} else if (reverseOf(action.operation, action.progress.kind === 'sent' ? action.progress.outcome : null) !== null) {
			reverse.push(action);
		}
	}
	for (const entry of state.entries) {
		if (isNeverAttempted(entry) && !dropped.includes(entry)
			&& dropped.some((other) => compareActions(other.action, entry.action) < 0 && dependsOn(entry.action, other.action))) {
			dropped.push(entry);
		}
	}
	return dropped.length === 0 && reverse.length === 0 ? null : {remove: dropped, reverse};
}

export type Failure =
	/** Never left the device. */
	| 'refused'
	| 'unreachable'
	| 'sign-in'
	/** Refused by the server before doing anything, as another account is connected. */
	| 'account-mismatch'
	| 'later'
	| 'server-error'
	| 'final';

export function failureOf(error: Error): Failure {
	if (error instanceof OfflineError) {
		return 'refused';
	}
	if (isUnreachable(error)) {
		return 'unreachable';
	}
	const code = 'code' in error && typeof error.code === 'string' ? error.code : null;
	if (code === GOOGLE_REAUTH_REQUIRED_CODE || code === GOOGLE_AUTH_MISCONFIGURED_CODE) {
		return 'sign-in';
	}
	if (code === ACCOUNT_MISMATCH_CODE) {
		return 'account-mismatch';
	}
	if (code !== null && RETRY_LATER_CODES.includes(code)) {
		return 'later';
	}
	return code === null && 'status' in error && error.status === 500 ? 'server-error' : 'final';
}

/** How far along a record is, to tell which of two copies is newer. */
export function rankOf(progress: Progress): number {
	return progress.kind === 'waiting' ? 0 : progress.kind === 'attempted' ? 1 : 2;
}

export function sentOutcomeOf(action: QueuedAction): Outcome | null {
	return action.progress.kind === 'sent' ? action.progress.outcome : null;
}
