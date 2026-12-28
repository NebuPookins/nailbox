/**
 * Holds the thread list state and re-renders the list on every change to it,
 * including the passing of time.
 */
import { shuffleHourOf } from '../shared/hide_until.js';
import type { MailboxAction } from '../shared/mailbox_actions.js';
import type { Mailbox, ThreadListView } from '../shared/mailbox.js';
import {
	changeConfirmed,
	changeFailed,
	changesStarted,
	changeWaiting,
	currentMailbox,
	initialThreadListState,
	pendingStarThreadIds,
	snapshotDiscarded,
	SAVED_UNSTARRED_PER_GROUP,
	snapshotReceived,
	snapshotRequested,
	snapshotRestored,
	threadListView,
	type ActionToStart,
	type Tick,
	type ThreadListState,
} from './thread_list_state.js';
import { shownThreadIds } from './thread_data_state.js';

/**
 * Ends started actions, all at once. succeeded is asked about each by its index
 * among those started: true keeps its effect as the server did it, false undoes
 * it, 'waiting' keeps it until it can be sent, and undefined leaves it as it is.
 */
export type SettleActions = (succeeded: (index: number) => boolean | 'waiting' | undefined) => void;

/** A mailbox GET that was sent. */
export interface MailboxRequest {
	readonly requestedAt: Tick;
	readonly sentAt: number;
}

export interface ThreadListStore {
	/** The mailbox as the user sees it, or null before the first one arrives. */
	mailbox(): Mailbox | null;
	/** Call when sending a mailbox GET, and pass the result to snapshotReceived. */
	snapshotRequested(): MailboxRequest;
	/** Returns what is now shown. */
	snapshotReceived(mailbox: Mailbox, request: MailboxRequest): ThreadListView;
	/** Shows a mailbox saved earlier, unless a fetched one is already shown. */
	snapshotRestored(mailbox: Mailbox, askedAt: number): ThreadListView;
	/** The threads of the longer list that is saved for reading offline. Only derived again after a change. */
	savedThreadIds(): readonly string[];
	/** Forgets everything, without rendering. */
	discard(): void;
	/** Shows the actions' effects at once. Returns what ends them. */
	begin(actions: readonly MailboxAction[], status?: 'in-flight' | 'waiting'): SettleActions;
	/** Runs work, which begins and ends actions, rendering once after all of it. */
	batch<T>(work: () => T): T;
	/**
	 * Re-renders as of the current time. Returns whether the clock hour changed
	 * since the last tick, which calls for a new mailbox.
	 */
	tick(): boolean;
}

export function createThreadListStore({ now, render }: {
	now: () => number;
	/** animateRemovals: whether rows that are no longer listed play the removal animation. */
	render: (view: ThreadListView, pendingStarThreadIds: ReadonlySet<string>, animateRemovals: boolean) => void;
}): ThreadListStore {
	// Only ever reassigned to the result of a thread_list_state transition.
	let state = initialThreadListState();
	let nextChangeNumber = 0;
	const createdHour = shuffleHourOf(now());
	/** The shown mailbox's selection is at least this recent. */
	const shownHour = function(): number {
		return state.snapshot === null ? createdHour : shuffleHourOf(state.snapshot.askedAt);
	};
	let savedList: { readonly from: ThreadListState['snapshot']; readonly threadIds: readonly string[] } | null = null;

	let batching = false;
	let renderOwed = false;

	/** Renders after a change to the pending actions, unless one is due at the end of a batch. */
	function renderChange(): void {
		if (batching) {
			renderOwed = true;
		} else if (state.snapshot !== null) {
			renderView();
		}
	}

	function renderView(animateRemovals: boolean = true): ThreadListView {
		const view = threadListView(state, now());
		render(view, pendingStarThreadIds(state), animateRemovals);
		return view;
	}

	function begin(actions: readonly MailboxAction[], status: 'in-flight' | 'waiting' = 'in-flight'): SettleActions {
		const changes = actions.map(function(action): ActionToStart {
			nextChangeNumber += 1;
			return { id: 'change-' + nextChangeNumber, action };
		});
		if (changes.length === 0) {
			return function() {};
		}
		state = changesStarted(state, changes, status);
		renderChange();
		return function(succeeded) {
			const outcomes = changes.flatMap(function({ id, action }, index) {
				const outcome = succeeded(index);
				return outcome === undefined ? [] : [{ id, action, outcome }];
			});
			const held = state.pending.length;
			state = outcomes.reduce(function(next, { id, outcome }) {
				if (outcome === 'waiting') {
					return changeWaiting(next, id);
				}
				return outcome ? changeConfirmed(next, id) : changeFailed(next, id);
			}, state);
			// A confirmed action stays applied, so the list only changes if one
			// is undone, or a star stops being pending.
			if (state.pending.length !== held || outcomes.some(function({ action }) { return action.type === 'set-starred'; })) {
				renderChange();
			}
		};
	}

	function batch<T>(work: () => T): T {
		if (batching) {
			return work();
		}
		batching = true;
		try {
			return work();
		} finally {
			batching = false;
			if (renderOwed) {
				renderOwed = false;
				renderChange();
			}
		}
	}

	return {
		mailbox: function() { return currentMailbox(state); },
		snapshotRequested: function() {
			const [requested, requestedAt] = snapshotRequested(state);
			state = requested;
			return { requestedAt, sentAt: now() };
		},
		snapshotReceived: function(mailbox, { requestedAt, sentAt }) {
			const previousHour = shownHour();
			state = snapshotReceived(state, mailbox, requestedAt, sentAt);
			// The first mailbox of an hour holds a different selection of the
			// reshuffled "when I have time" threads, none of which the user removed.
			return renderView(shownHour() === previousHour);
		},
		snapshotRestored: function(mailbox, askedAt) {
			state = snapshotRestored(state, mailbox, askedAt);
			return renderView(false);
		},
		savedThreadIds: function() {
			// Without the pending actions, so that one user action costs one
			// derivation. Threads that are gone are left out by whoever downloads.
			if (savedList === null || savedList.from !== state.snapshot) {
				savedList = { from: state.snapshot, threadIds: shownThreadIds(threadListView({ ...state, pending: [] }, now(), SAVED_UNSTARRED_PER_GROUP)) };
			}
			return savedList.threadIds;
		},
		discard: function() {
			state = snapshotDiscarded(state);
		},
		begin,
		batch,
		tick: function() {
			if (state.snapshot !== null) {
				renderView();
			}
			return shuffleHourOf(now()) !== shownHour();
		},
	};
}
