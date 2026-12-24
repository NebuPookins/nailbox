/**
 * The triage actions as plain data, so that they can be saved on the device and
 * sent later. Each holds exactly what its request needs, as the user saw it
 * when they acted: how it shows in the list, what it must be sent after, and
 * what would reverse it all follow from that.
 */
import {z} from 'zod';

import {asNotARealReply} from '../shared/follow_up.js';
import type {CapturedThread, InboxExit, MailboxAction} from '../shared/mailbox_actions.js';
import type {SetHideUntil} from '../shared/mailbox.js';
import {bundleRemovalResponseSchema, hideUntilValueSchema, mailboxThreadSchema, setHideUntilSchema, type AppApi, type HideUntilValue, type Result} from './api.js';

const messageIds = z.tuple([z.string()], z.string());
const capturedThread: z.ZodType<CapturedThread> = z.object({thread: mailboxThreadSchema, hideUntil: setHideUntilSchema.optional()});
/** null if the mailbox didn't hold the thread, so the list has nothing to change back. */
const captured = capturedThread.nullable();

const threadId = z.string();
const bundleId = z.string();

export const operationSchema = z.discriminatedUnion('type', [
	z.object({type: z.literal('archive'), threadId, seen: messageIds, captured}),
	z.object({type: z.literal('trash'), threadId, seen: messageIds, captured}),
	z.object({type: z.literal('spam'), threadId, seen: messageIds, captured}),
	z.object({type: z.literal('move'), threadId, labelId: z.string(), seen: messageIds, sawLabel: z.boolean().optional(), captured}),
	z.object({type: z.literal('unarchive'), threadId, captured}),
	z.object({type: z.literal('untrash'), threadId, captured}),
	z.object({type: z.literal('unspam'), threadId, captured}),
	/** addedLabelIds is null until the move it undoes has said what it added. */
	z.object({type: z.literal('unmove'), threadId, labelId: z.string(), sawLabel: z.boolean().optional(), addedLabelIds: z.array(z.string()).nullable(), captured}),
	z.object({type: z.literal('hide'), threadId, value: hideUntilValueSchema, seenThrough: z.number()}),
	z.object({type: z.literal('star'), threadId, seen: messageIds}),
	z.object({type: z.literal('unstar'), threadId, seen: messageIds.nullable()}),
	z.object({type: z.literal('noReplyNeeded'), threadId, seen: messageIds, captured}),
	z.object({type: z.literal('unmarkNoReplyNeeded'), threadId, captured}),
	/** The captured thread's messageIds are those the user had seen. */
	z.object({type: z.literal('notARealReply'), threadId, replyMessageIds: z.array(z.string()), captured}),
	/** messageIds is null until the action it undoes has said which it ignored. */
	z.object({type: z.literal('unmarkNotARealReply'), threadId, messageIds: z.array(z.string()).nullable(), replyMessageIds: z.array(z.string()), captured}),
	z.object({type: z.literal('createBundle'), bundleId, threadIds: z.array(z.string())}),
	z.object({type: z.literal('editBundle'), bundleId, threadIds: z.array(z.string()), mergeBundleIds: z.array(z.string())}),
	/** threadIds are the members, which it must be sent in order with. */
	z.object({type: z.literal('ungroup'), bundleId, threadIds: z.array(z.string())}),
	z.object({type: z.literal('archiveBundle'), bundleId, seen: z.record(z.string(), messageIds), captured: z.array(capturedThread)}),
	z.object({type: z.literal('labelBundle'), bundleId, labelId: z.string(), seen: z.record(z.string(), messageIds)}),
	z.object({type: z.literal('hideBundle'), bundleId, value: hideUntilValueSchema, seenThrough: z.record(z.string(), z.number())}),
]);

export type Operation = z.infer<typeof operationSchema>;

/** What a successful request said, which later actions or announcements need. */
export const outcomeSchema = z.discriminatedUnion('kind', [
	z.object({kind: z.literal('done')}),
	z.object({kind: z.literal('moved'), addedLabelIds: z.array(z.string())}),
	z.object({kind: z.literal('ignored'), messageIds: z.array(z.string())}),
	bundleRemovalResponseSchema.extend({kind: z.literal('removed')}),
]);

export type Outcome = z.infer<typeof outcomeSchema>;

/** How many of a bundle's threads stayed in the inbox for good. */
export function keptThreadCount(outcome: Outcome): number {
	return outcome.kind === 'removed' ? outcome.skippedThreadIds.length + outcome.failedThreadIds.length - outcome.retryableThreadIds.length : 0;
}

type ThreadOperationType = Extract<Operation, {threadId: string}>['type'];
type BundleOperationType = Extract<Operation, {bundleId: string}>['type'];

/** What an operation does and to what, without what sending it takes. */
export type Target =
	| {readonly type: Exclude<ThreadOperationType, 'move'>; readonly threadId: string}
	| {readonly type: 'move'; readonly threadId: string; readonly labelId: string}
	| {readonly type: Exclude<BundleOperationType, 'labelBundle'>; readonly bundleId: string}
	| {readonly type: 'labelBundle'; readonly bundleId: string; readonly labelId: string};

function unreachableCase(value: never): never {
	throw new Error(`Unknown operation: ${JSON.stringify(value)}`);
}

function leaving(threadIds: readonly string[], to: InboxExit): MailboxAction[] {
	return threadIds.map((id) => ({type: 'leave-inbox', threadIds: [id], to}));
}

function restoring(one: CapturedThread | null, removedLabelIds: readonly string[] = []): MailboxAction[] {
	return one === null ? [] : [{type: 'restore', threads: [one], removedLabelIds}];
}

/**
 * How the operation shows in the list. For one on several threads there is one
 * action per thread, in the order of bundleRemovalThreadIds; once sent, only
 * those that left the inbox.
 */
export function effectsOf(operation: Operation, madeAt: number, outcome: Outcome | null = null): MailboxAction[] {
	const left = (ids: readonly string[]): readonly string[] => (
		outcome?.kind === 'removed' ? ids.filter((id) => outcome.threadIds.includes(id)) : ids
	);
	const hidden = (value: HideUntilValue, seenThrough: number): SetHideUntil => ({...value, hiddenOn: madeAt, seenThrough});
	switch (operation.type) {
		case 'archive':
		case 'trash':
		case 'spam':
			return leaving([operation.threadId], {kind: operation.type});
		case 'move':
			return leaving([operation.threadId], {kind: 'label', labelId: operation.labelId});
		case 'unarchive':
		case 'untrash':
		case 'unspam':
			return restoring(operation.captured);
		case 'unmove': {
			const added = operation.addedLabelIds ?? (operation.sawLabel === false ? [operation.labelId] : []);
			// The server's undo takes off what the move added, and leaves it read.
			return restoring(operation.captured, [...added, 'UNREAD']);
		}
		case 'hide':
			return [{type: 'hide', hideUntils: {[operation.threadId]: hidden(operation.value, operation.seenThrough)}}];
		case 'star':
		case 'unstar':
			return [{type: 'set-starred', threadId: operation.threadId, starred: operation.type === 'star'}];
		case 'noReplyNeeded':
			return operation.captured === null ? [] : [{type: 'set-follow-up', captured: operation.captured, followUp: {kind: 'untracked'}}];
		case 'notARealReply':
			return operation.captured === null ? [] : [{type: 'set-follow-up', captured: operation.captured, followUp: asNotARealReply(operation.captured.thread.followUp)}];
		case 'unmarkNoReplyNeeded':
		case 'unmarkNotARealReply':
			return operation.captured === null ? [] : [{type: 'set-follow-up', captured: operation.captured, followUp: operation.captured.thread.followUp}];
		case 'createBundle':
			return [{type: 'create-bundle', bundle: {bundleId: operation.bundleId, threadIds: operation.threadIds, createdAt: madeAt}}];
		case 'editBundle':
			return [{type: 'update-bundle', bundleId: operation.bundleId, threadIds: operation.threadIds, mergeBundleIds: operation.mergeBundleIds}];
		case 'ungroup':
			return [{type: 'delete-bundle', bundleId: operation.bundleId}];
		case 'archiveBundle':
			return leaving(left(Object.keys(operation.seen)), {kind: 'archive'});
		case 'labelBundle':
			return leaving(left(Object.keys(operation.seen)), {kind: 'label', labelId: operation.labelId});
		case 'hideBundle':
			return [{type: 'hide', hideUntils: Object.fromEntries(Object.entries(operation.seenThrough).map(([id, seenThrough]) => [id, hidden(operation.value, seenThrough)]))}];
		default:
			return unreachableCase(operation);
	}
}

/** The threads a bundle removal acts on; none for any other operation. */
export function bundleRemovalThreadIds(operation: Operation): string[] {
	return operation.type === 'archiveBundle' || operation.type === 'labelBundle' ? Object.keys(operation.seen) : [];
}

export function threadIdsOf(operation: Operation): readonly string[] {
	switch (operation.type) {
		case 'createBundle':
		case 'editBundle':
		case 'ungroup':
			return operation.threadIds;
		case 'archiveBundle':
		case 'labelBundle':
			return Object.keys(operation.seen);
		case 'hideBundle':
			return Object.keys(operation.seenThrough);
		default:
			return [operation.threadId];
	}
}

export function bundleIdsOf(operation: Operation): readonly string[] {
	if (!('bundleId' in operation)) {
		return [];
	}
	return operation.type === 'editBundle' ? [operation.bundleId, ...operation.mergeBundleIds] : [operation.bundleId];
}

export function threadKey(threadId: string): string {
	return `thread:${threadId}`;
}

export function bundleKey(bundleId: string): string {
	return `bundle:${bundleId}`;
}

/** Operations that share a key are sent in the order they were made. */
export function keysOf(operation: Operation): string[] {
	return [
		...threadIdsOf(operation).map(threadKey),
		...bundleIdsOf(operation).map(bundleKey),
	];
}

/** What sends the operation. A new operation can't be forgotten here: it wouldn't type-check. */
export function requestOf(operation: Operation, appApi: AppApi): () => Promise<Result<Outcome>> {
	async function done(result: Promise<Result<unknown>>): Promise<Result<Outcome>> {
		const answer = await result;
		return answer.ok ? {ok: true, value: {kind: 'done'}} : answer;
	}
	async function removed(result: ReturnType<AppApi['archiveBundle']>): Promise<Result<Outcome>> {
		const answer = await result;
		return answer.ok ? {ok: true, value: {kind: 'removed', ...answer.value}} : answer;
	}
	switch (operation.type) {
		case 'archive':
			return () => done(appApi.archiveThread(operation.threadId, operation.seen));
		case 'trash':
			return () => done(appApi.deleteThread(operation.threadId, operation.seen));
		case 'spam':
			return () => done(appApi.markThreadAsSpam(operation.threadId, operation.seen));
		case 'move':
			return async () => {
				const answer = await appApi.moveThreadToLabel(operation.threadId, operation.labelId, operation.seen, operation.sawLabel);
				return answer.ok ? {ok: true, value: {kind: 'moved', addedLabelIds: answer.value.addedLabelIds}} : answer;
			};
		case 'unarchive':
			return () => done(appApi.unarchiveThread(operation.threadId));
		case 'untrash':
			return () => done(appApi.untrashThread(operation.threadId));
		case 'unspam':
			return () => done(appApi.unspamThread(operation.threadId));
		case 'unmove':
			return () => done(appApi.unmoveThread(operation.threadId, {addedLabelIds: operation.addedLabelIds ?? []}));
		case 'hide':
			return () => done(appApi.hideThread(operation.threadId, operation.value, operation.seenThrough));
		case 'star':
			return () => done(appApi.starThread(operation.threadId, operation.seen));
		case 'unstar':
			return () => done(appApi.unstarThread(operation.threadId));
		case 'noReplyNeeded':
			return () => done(appApi.markNoReplyNeeded(operation.threadId, operation.seen));
		case 'unmarkNoReplyNeeded':
			return () => done(appApi.unmarkNoReplyNeeded(operation.threadId));
		case 'notARealReply':
			return async () => {
				const answer = await appApi.markNotARealReply(operation.threadId, operation.replyMessageIds);
				return answer.ok ? {ok: true, value: {kind: 'ignored', messageIds: answer.value.messageIds}} : answer;
			};
		case 'unmarkNotARealReply':
			return () => done(appApi.unmarkNotARealReply(operation.threadId, [...(operation.messageIds ?? operation.replyMessageIds)]));
		case 'createBundle':
			return () => done(appApi.createBundle(operation.bundleId, operation.threadIds));
		case 'editBundle':
			return () => done(appApi.updateBundle(operation.bundleId, operation.threadIds, operation.mergeBundleIds));
		case 'ungroup':
			return () => done(appApi.deleteBundle(operation.bundleId));
		case 'archiveBundle':
			return () => removed(appApi.archiveBundle(operation.bundleId, operation.seen));
		case 'labelBundle':
			return () => removed(appApi.addLabelToBundle(operation.bundleId, operation.labelId, operation.seen));
		case 'hideBundle':
			return () => done(appApi.hideBundle(operation.bundleId, operation.value, operation.seenThrough));
		default:
			return unreachableCase(operation);
	}
}

/**
 * The operations that reverse this one, for Undo once it may have reached the
 * server; null if there is no reversing it. outcome is null until it is sent.
 */
export function reverseOf(operation: Operation, outcome: Outcome | null): Operation[] | null {
	switch (operation.type) {
		case 'archive':
			return [{type: 'unarchive', threadId: operation.threadId, captured: operation.captured}];
		case 'trash':
			return [{type: 'untrash', threadId: operation.threadId, captured: operation.captured}];
		case 'spam':
			return [{type: 'unspam', threadId: operation.threadId, captured: operation.captured}];
		case 'move': {
			const {threadId, labelId, sawLabel, captured} = operation;
			return [{type: 'unmove', threadId, labelId, sawLabel, captured, addedLabelIds: outcome?.kind === 'moved' ? outcome.addedLabelIds : null}];
		}
		case 'star':
			return [{type: 'unstar', threadId: operation.threadId, seen: operation.seen}];
		case 'unstar':
			return operation.seen === null ? null : [{type: 'star', threadId: operation.threadId, seen: operation.seen}];
		case 'noReplyNeeded':
			return [{type: 'unmarkNoReplyNeeded', threadId: operation.threadId, captured: operation.captured}];
		case 'notARealReply': {
			const {threadId, replyMessageIds, captured} = operation;
			return [{type: 'unmarkNotARealReply', threadId, replyMessageIds, captured, messageIds: outcome?.kind === 'ignored' ? outcome.messageIds : null}];
		}
		case 'archiveBundle': {
			const threadIds = outcome?.kind === 'removed'
				? outcome.threadIds.filter((id) => !outcome.alreadyOutThreadIds.includes(id))
				: Object.keys(operation.seen);
			return threadIds.map((id): Operation => ({
				type: 'unarchive',
				threadId: id,
				captured: operation.captured.find((one) => one.thread.threadId === id) ?? null,
			}));
		}
		default:
			return null;
	}
}

/** Whether the reverse would put back a thread that the action it undoes found already out of the inbox. */
export function isNeedless(reverse: Operation, outcome: Outcome): boolean {
	return reverse.type === 'unarchive' && outcome.kind === 'removed' && outcome.alreadyOutThreadIds.includes(reverse.threadId);
}

/** A reverse with what the action it undoes has now said; unchanged if it needs nothing. */
export function filledFrom(reverse: Operation, outcome: Outcome): Operation {
	if (reverse.type === 'unmove' && outcome.kind === 'moved') {
		return {...reverse, addedLabelIds: outcome.addedLabelIds};
	}
	if (reverse.type === 'unmarkNotARealReply' && outcome.kind === 'ignored') {
		return {...reverse, messageIds: outcome.messageIds};
	}
	return reverse;
}

/** A bundle removal narrowed to these threads, to send it again for them. */
export function onlyThreads(operation: Operation, threadIds: readonly string[]): Operation {
	if (operation.type !== 'archiveBundle' && operation.type !== 'labelBundle') {
		return operation;
	}
	const seen = Object.fromEntries(Object.entries(operation.seen).filter(([id]) => threadIds.includes(id)));
	return operation.type === 'labelBundle'
		? {...operation, seen}
		: {...operation, seen, captured: operation.captured.filter((one) => threadIds.includes(one.thread.threadId))};
}
