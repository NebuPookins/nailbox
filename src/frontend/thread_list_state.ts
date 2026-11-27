import type { ThreadGroup, ThreadRowItem, ThreadSummary } from './thread_grouping.js';

/** Logical clock value; only meaningful relative to other Ticks from the same state. */
export type Tick = number & { readonly __brand: 'Tick' };

function toTick(value: number): Tick {
	return value as Tick;
}

export type RemovalTarget =
	| { readonly kind: 'thread'; readonly threadId: string }
	| { readonly kind: 'bundle'; readonly bundleId: string };

/** What a pending change does to the rows the server snapshot shows. */
export type PendingEffect =
	| { readonly kind: 'remove'; readonly target: RemovalTarget }
	| { readonly kind: 'set-starred'; readonly threadId: string; readonly starred: boolean };

/**
 * A change the user asked for that the latest server snapshot may not reflect yet.
 * In-flight: the server has not confirmed the action. Confirmed: it has, as of `confirmedAt`.
 */
export type PendingChange =
	| { readonly id: string; readonly effect: PendingEffect; readonly status: 'in-flight' }
	| { readonly id: string; readonly effect: PendingEffect; readonly status: 'confirmed'; readonly confirmedAt: Tick };

export interface ServerSnapshot {
	readonly groups: readonly ThreadGroup[];
	/** When the GET was sent, not when it returned. */
	readonly requestedAt: Tick;
}

export interface ThreadListState {
	readonly clock: Tick;
	readonly snapshot: ServerSnapshot | null;
	readonly pending: readonly PendingChange[];
}

export function initialThreadListState(): ThreadListState {
	return { clock: toTick(0), snapshot: null, pending: [] };
}

export function changeStarted(state: ThreadListState, id: string, effect: PendingEffect): ThreadListState {
	return { ...state, pending: [...state.pending, { id, effect, status: 'in-flight' }] };
}

/** The server finished the action; any snapshot requested from now on reflects it. */
export function changeConfirmed(state: ThreadListState, id: string): ThreadListState {
	const confirmedAt = toTick(state.clock + 1);
	return {
		...state,
		clock: confirmedAt,
		pending: state.pending.map(function(change): PendingChange {
			return change.id === id && change.status === 'in-flight'
				? { ...change, status: 'confirmed', confirmedAt }
				: change;
		}),
	};
}

/** The action failed, so the snapshot's rows show again. */
export function changeFailed(state: ThreadListState, id: string): ThreadListState {
	return { ...state, pending: state.pending.filter(function(change) { return change.id !== id; }) };
}

/** The caller sends the snapshot GET tagged with the returned tick. */
export function snapshotRequested(state: ThreadListState): [ThreadListState, Tick] {
	const requestedAt = toTick(state.clock + 1);
	return [{ ...state, clock: requestedAt }, requestedAt];
}

export function snapshotReceived(state: ThreadListState, groups: readonly ThreadGroup[], requestedAt: Tick): ThreadListState {
	if (state.snapshot && state.snapshot.requestedAt > requestedAt) {
		return state;
	}
	return {
		...state,
		snapshot: { groups, requestedAt },
		// A GET sent after the server finished the action is authoritative about it.
		pending: state.pending.filter(function(change) {
			return change.status === 'in-flight' || change.confirmedAt >= requestedAt;
		}),
	};
}

function removeThreadFromItems(items: readonly ThreadRowItem[], threadId: string): ThreadRowItem[] {
	return items.flatMap(function(item): ThreadRowItem[] {
		if (item.type === 'bundle') {
			const containsThread = item.threadIds.includes(threadId);
			if (!containsThread) {
				return [item];
			}
			const remainingMemberThreads = (item.memberThreads || [])
				.filter(function(thread) { return thread.threadId !== threadId; });
			const remainingThreadIds = item.threadIds.filter(function(id) { return id !== threadId; });
			if (remainingThreadIds.length >= 2) {
				return [{
					...item,
					threadIds: remainingThreadIds,
					threadCount: remainingMemberThreads.length,
					memberThreads: remainingMemberThreads,
					starred: remainingMemberThreads.some(function(member) { return member.starred; }),
				}];
			}
			if (remainingMemberThreads.length === 1) {
				return [remainingMemberThreads[0]];
			}
			return [];
		}
		if (item.threadId === threadId) {
			return [];
		}
		return [item];
	});
}

function removeBundleFromItems(items: readonly ThreadRowItem[], bundleId: string): ThreadRowItem[] {
	return items.filter(function(item) { return item.type !== 'bundle' || item.bundleId !== bundleId; });
}

function applyRemoval(groups: readonly ThreadGroup[], target: RemovalTarget): readonly ThreadGroup[] {
	return groups
		.map(function(group): ThreadGroup {
			return {
				...group,
				items: target.kind === 'thread'
					? removeThreadFromItems(group.items, target.threadId)
					: removeBundleFromItems(group.items, target.bundleId),
			};
		})
		.filter(function(group) { return group.items.length > 0; });
}

function withThreadStar(thread: ThreadSummary, threadId: string, starred: boolean): ThreadSummary {
	return thread.threadId === threadId ? { ...thread, starred } : thread;
}

function applyStarToItem(item: ThreadRowItem, threadId: string, starred: boolean): ThreadRowItem {
	if (item.type === 'bundle') {
		if (!item.memberThreads) {
			return item;
		}
		const memberThreads = item.memberThreads.map(function(member) { return withThreadStar(member, threadId, starred); });
		return { ...item, memberThreads, starred: memberThreads.some(function(member) { return member.starred; }) };
	}
	return withThreadStar(item, threadId, starred);
}

function applyStar(groups: readonly ThreadGroup[], threadId: string, starred: boolean): readonly ThreadGroup[] {
	return groups.map(function(group): ThreadGroup {
		return { ...group, items: group.items.map(function(item) { return applyStarToItem(item, threadId, starred); }) };
	});
}

function applyEffect(groups: readonly ThreadGroup[], effect: PendingEffect): readonly ThreadGroup[] {
	return effect.kind === 'remove'
		? applyRemoval(groups, effect.target)
		: applyStar(groups, effect.threadId, effect.starred);
}

/** The server's latest snapshot with every pending change applied, in the order the user made them. */
export function visibleGroups(state: ThreadListState): readonly ThreadGroup[] {
	return state.pending.reduce(
		function(groups, change) { return applyEffect(groups, change.effect); },
		state.snapshot?.groups ?? []
	);
}

/** Threads whose star change the server has not answered yet. */
export function pendingStarThreadIds(state: ThreadListState): ReadonlySet<string> {
	return new Set(state.pending.flatMap(function(change): string[] {
		return change.status === 'in-flight' && change.effect.kind === 'set-starred' ? [change.effect.threadId] : [];
	}));
}
