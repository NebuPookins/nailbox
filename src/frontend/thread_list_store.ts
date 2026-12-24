/**
 * Holds the thread list state and re-renders the list on every change to it,
 * including the passing of time.
 */
import { shuffleHourOf } from '../shared/hide_until.js';
import type { MailboxAction } from '../shared/mailbox_actions.js';
import type { Mailbox, ThreadListView } from '../shared/mailbox.js';
import type { Result } from './api.js';
import {
	changeConfirmed,
	changeFailed,
	changesStarted,
	currentMailbox,
	initialThreadListState,
	pendingStarThreadIds,
	snapshotDiscarded,
	SAVED_ITEMS_PER_GROUP,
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
 * it, and undefined leaves it pending.
 */
export type SettleActions = (succeeded: (index: number) => boolean | undefined) => void;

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
	begin(actions: readonly MailboxAction[]): SettleActions;
	/**
	 * Shows the actions' effects at once, then keeps them or undoes them
	 * depending on how the request ends. A rejected request counts as a failure
	 * and is rethrown.
	 */
	run<T>(actions: readonly MailboxAction[], request: () => Promise<Result<T>>): Promise<Result<T>>;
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

	function renderView(animateRemovals: boolean = true): ThreadListView {
		const view = threadListView(state, now());
		render(view, pendingStarThreadIds(state), animateRemovals);
		return view;
	}

	function begin(actions: readonly MailboxAction[]): SettleActions {
		const changes = actions.map(function(action): ActionToStart {
			nextChangeNumber += 1;
			return { id: 'change-' + nextChangeNumber, action };
		});
		if (changes.length === 0) {
			return function() {};
		}
		state = changesStarted(state, changes);
		renderView();
		return function(succeeded) {
			const outcomes = changes.flatMap(function({ id, action }, index) {
				const outcome = succeeded(index);
				return outcome === undefined ? [] : [{ id, action, outcome }];
			});
			state = outcomes.reduce(function(next, { id, outcome }) {
				return outcome ? changeConfirmed(next, id) : changeFailed(next, id);
			}, state);
			// A confirmed action stays applied, so the list only changes if one
			// is undone, or a star stops being pending.
			if (outcomes.some(function({ action, outcome }) { return !outcome || action.type === 'set-starred'; })) {
				renderView();
			}
		};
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
				savedList = { from: state.snapshot, threadIds: shownThreadIds(threadListView({ ...state, pending: [] }, now(), SAVED_ITEMS_PER_GROUP)) };
			}
			return savedList.threadIds;
		},
		discard: function() {
			state = snapshotDiscarded(state);
		},
		begin,
		async run<T>(actions: readonly MailboxAction[], request: () => Promise<Result<T>>): Promise<Result<T>> {
			const settle = begin(actions);
			let result: Result<T>;
			try {
				result = await request();
			} catch (error) {
				console.error('Request for a list action threw', { actions }, error);
				settle(function() { return false; });
				throw error;
			}
			settle(function() { return result.ok; });
			return result;
		},
		tick: function() {
			if (state.snapshot !== null) {
				renderView();
			}
			return shuffleHourOf(now()) !== shownHour();
		},
	};
}
