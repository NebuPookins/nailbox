/**
 * Holds the thread list state and re-renders the list on every change to it,
 * including the passing of time.
 */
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

const HOUR_MS = 60 * 60 * 1000;

/** Ends a started action: keeps its effect if the server did it, else undoes it. */
export type SettleAction = (succeeded: boolean) => void;

export interface ThreadListStore {
	/** The mailbox as the user sees it, or null before the first one arrives. */
	mailbox(): Mailbox | null;
	/** Call when sending a mailbox GET, and pass the result to snapshotReceived. */
	snapshotRequested(): Tick;
	/** Returns what is now shown. */
	snapshotReceived(mailbox: Mailbox, requestedAt: Tick): ThreadListView;
	/** Forgets everything, without rendering. */
	discard(): void;
	/** Shows the actions' effects at once. Returns one SettleAction per action, in order. */
	begin(actions: readonly MailboxAction[]): SettleAction[];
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
	render: (view: ThreadListView, pendingStarThreadIds: ReadonlySet<string>) => void;
}): ThreadListStore {
	// Only ever reassigned to the result of a thread_list_state transition.
	let state = initialThreadListState();
	let nextChangeNumber = 0;
	const hourNow = function(): number { return Math.floor(now() / HOUR_MS); };
	let lastTickHour = hourNow();
	let lastSnapshotHour = hourNow();
	let lastListedThreadIds: ReadonlySet<string> = new Set();

	/** @param alsoListed threads to report as listed, so their rows go without looking removed */
	function renderView(alsoListed: ReadonlySet<string> = new Set()): ThreadListView {
		const view = threadListView(state, now());
		lastListedThreadIds = view.listedThreadIds;
		const shown = alsoListed.size === 0
			? view
			: { ...view, listedThreadIds: new Set([...view.listedThreadIds, ...alsoListed]) };
		render(shown, pendingStarThreadIds(state));
		return view;
	}

	function begin(actions: readonly MailboxAction[]): SettleAction[] {
		const changes = actions.map(function(action): ActionToStart {
			nextChangeNumber += 1;
			return { id: 'change-' + nextChangeNumber, action };
		});
		if (changes.length === 0) {
			return [];
		}
		state = changesStarted(state, changes);
		renderView();
		return changes.map(function({ id }): SettleAction {
			return function(succeeded) {
				state = succeeded ? changeConfirmed(state, id) : changeFailed(state, id);
				renderView();
			};
		});
	}

	return {
		mailbox: function() { return currentMailbox(state); },
		snapshotRequested: function() {
			const [requested, requestedAt] = snapshotRequested(state);
			state = requested;
			return requestedAt;
		},
		snapshotReceived: function(mailbox, requestedAt) {
			state = snapshotReceived(state, mailbox, requestedAt);
			// The first mailbox of an hour holds a different selection of the
			// reshuffled "when I have time" threads, none of which the user removed.
			const hour = hourNow();
			const reshuffled = hour !== lastSnapshotHour;
			lastSnapshotHour = hour;
			return renderView(reshuffled ? lastListedThreadIds : new Set());
		},
		discard: function() {
			state = snapshotDiscarded(state);
			lastListedThreadIds = new Set();
		},
		begin,
		async run<T>(actions: readonly MailboxAction[], request: () => Promise<Result<T>>): Promise<Result<T>> {
			const settles = begin(actions);
			let result: Result<T>;
			try {
				result = await request();
			} catch (error) {
				console.error('Request for a list action threw', { actions }, error);
				settles.forEach(function(settle) { settle(false); });
				throw error;
			}
			settles.forEach(function(settle) { settle(result.ok); });
			return result;
		},
		tick: function() {
			const hour = hourNow();
			const hourChanged = hour !== lastTickHour;
			lastTickHour = hour;
			if (state.snapshot !== null) {
				renderView();
			}
			return hourChanged;
		},
	};
}
