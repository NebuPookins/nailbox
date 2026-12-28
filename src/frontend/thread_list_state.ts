/**
 * What the thread list shows: the server's latest mailbox, with the user's
 * actions that it may not reflect yet applied to it.
 */
import {applyActions, type MailboxAction} from '../shared/mailbox_actions.js';
import {threadListViewOf, type Mailbox, type ThreadListView} from '../shared/mailbox.js';

/** How many rows each group on the main page shows, besides its starred ones. */
export const MAX_UNSTARRED_PER_GROUP = 10;
/** How many rows of each group are saved for reading offline, besides its starred ones. */
export const SAVED_UNSTARRED_PER_GROUP = 50;

/** Logical clock value; only meaningful relative to other Ticks from the same state. */
export type Tick = number & { readonly __brand: 'Tick' };

function toTick(value: number): Tick {
	return value as Tick;
}

export interface ActionToStart {
	readonly id: string;
	readonly action: MailboxAction;
}

/**
 * An action the user took that the latest server mailbox may not reflect yet.
 * In-flight: the server has not confirmed it. Waiting: it is saved, to be sent
 * later. Confirmed: the server has it, as of `confirmedAt`.
 */
export type PendingChange =
	| ActionToStart & { readonly status: 'in-flight' | 'waiting' }
	| ActionToStart & { readonly status: 'confirmed'; readonly confirmedAt: Tick };

export interface ServerSnapshot {
	readonly mailbox: Mailbox;
	/** When the GET was sent, not when it returned. */
	readonly requestedAt: Tick;
	/** The same moment as time of day, in milliseconds. */
	readonly askedAt: number;
}

export interface ThreadListState {
	readonly clock: Tick;
	readonly snapshot: ServerSnapshot | null;
	readonly pending: readonly PendingChange[];
}

export function initialThreadListState(): ThreadListState {
	return { clock: toTick(0), snapshot: null, pending: [] };
}

export function changesStarted(state: ThreadListState, changes: readonly ActionToStart[], status: 'in-flight' | 'waiting' = 'in-flight'): ThreadListState {
	return {
		...state,
		pending: [...state.pending, ...changes.map(function(change): PendingChange { return { ...change, status }; })],
	};
}

/** The action is not being sent for now, so it no longer blocks its toggle. */
export function changeWaiting(state: ThreadListState, id: string): ThreadListState {
	return {
		...state,
		pending: state.pending.map(function(change): PendingChange {
			return change.id === id && change.status === 'in-flight' ? { ...change, status: 'waiting' } : change;
		}),
	};
}

/** The server finished the action; any snapshot requested from now on reflects it. */
export function changeConfirmed(state: ThreadListState, id: string): ThreadListState {
	const confirmedAt = toTick(state.clock + 1);
	return {
		...state,
		clock: confirmedAt,
		pending: state.pending.map(function(change): PendingChange {
			return change.id === id && change.status !== 'confirmed'
				? { ...change, status: 'confirmed', confirmedAt }
				: change;
		}),
	};
}

/** The action failed, so its effect is undone. */
export function changeFailed(state: ThreadListState, id: string): ThreadListState {
	return { ...state, pending: state.pending.filter(function(change) { return change.id !== id; }) };
}

/** The caller sends the snapshot GET tagged with the returned tick. */
export function snapshotRequested(state: ThreadListState): [ThreadListState, Tick] {
	const requestedAt = toTick(state.clock + 1);
	return [{ ...state, clock: requestedAt }, requestedAt];
}

export function snapshotReceived(state: ThreadListState, mailbox: Mailbox, requestedAt: Tick, askedAt: number): ThreadListState {
	if (state.snapshot && state.snapshot.requestedAt > requestedAt) {
		return state;
	}
	return {
		...state,
		snapshot: { mailbox, requestedAt, askedAt },
		// A GET sent after the server finished the action is authoritative about it.
		pending: state.pending.filter(function(change) {
			return change.status !== 'confirmed' || change.confirmedAt >= requestedAt;
		}),
	};
}

/** A mailbox saved earlier, which counts as older than any that is asked for. */
export function snapshotRestored(state: ThreadListState, mailbox: Mailbox, askedAt: number): ThreadListState {
	return snapshotReceived(state, mailbox, toTick(0), askedAt);
}

/** Forgets the mailbox and the pending actions, e.g. on disconnecting. */
export function snapshotDiscarded(state: ThreadListState): ThreadListState {
	return { clock: state.clock, snapshot: null, pending: [] };
}

/** The server's latest mailbox with every pending action applied, in the order the user took them. */
export function currentMailbox(state: ThreadListState): Mailbox | null {
	if (state.snapshot === null) {
		return null;
	}
	// Many actions may be waiting, and this is asked several times per change.
	const known = currentMailboxes.get(state);
	if (known !== undefined) {
		return known;
	}
	const mailbox = applyActions(state.snapshot.mailbox, state.pending.map(function(change) { return change.action; }));
	currentMailboxes.set(state, mailbox);
	return mailbox;
}

const currentMailboxes = new WeakMap<ThreadListState, Mailbox>();

/**
 * What to show as of `now`; nothing before the first snapshot arrives. The
 * shuffle is that of the hour the mailbox was asked for, so that offline it
 * doesn't move on to threads that were never downloaded.
 */
export function threadListView(state: ThreadListState, now: number, maxUnstarredPerGroup: number = MAX_UNSTARRED_PER_GROUP): ThreadListView {
	const mailbox = currentMailbox(state);
	return mailbox === null
		? { groups: [], listedThreadIds: new Set() }
		: threadListViewOf(mailbox, now, maxUnstarredPerGroup, state.snapshot?.askedAt);
}

/** Threads whose star change the server has not answered yet. */
export function pendingStarThreadIds(state: ThreadListState): ReadonlySet<string> {
	return new Set(state.pending.flatMap(function(change): string[] {
		return change.status === 'in-flight' && change.action.type === 'set-starred' ? [change.action.threadId] : [];
	}));
}
