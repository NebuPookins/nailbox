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
	snapshotReceived,
	snapshotRequested,
	threadListView,
	type ActionToStart,
	type Tick,
} from './thread_list_state.js';

/**
 * Ends started actions, all at once. succeeded is asked about each by its index
 * among those started: true keeps its effect as the server did it, false undoes
 * it, and undefined leaves it pending.
 */
export type SettleActions = (succeeded: (index: number) => boolean | undefined) => void;

export interface ThreadListStore {
	/** The mailbox as the user sees it, or null before the first one arrives. */
	mailbox(): Mailbox | null;
	/** Call when sending a mailbox GET, and pass the result to snapshotReceived. */
	snapshotRequested(): Tick;
	/** Returns what is now shown. */
	snapshotReceived(mailbox: Mailbox, requestedAt: Tick): ThreadListView;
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
	const hourNow = function(): number { return shuffleHourOf(now()); };
	/** When the latest mailbox was asked for, so its selection is at least this recent. */
	let snapshotRequestedHour = hourNow();
	let requestHour = hourNow();
	let lastSnapshotHour = hourNow();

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
			requestHour = hourNow();
			return requestedAt;
		},
		snapshotReceived: function(mailbox, requestedAt) {
			state = snapshotReceived(state, mailbox, requestedAt);
			// The first mailbox of an hour holds a different selection of the
			// reshuffled "when I have time" threads, none of which the user removed.
			const hour = hourNow();
			const reshuffled = hour !== lastSnapshotHour;
			lastSnapshotHour = hour;
			snapshotRequestedHour = requestHour;
			return renderView(!reshuffled);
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
			return hourNow() !== snapshotRequestedHour;
		},
	};
}
