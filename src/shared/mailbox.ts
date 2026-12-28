/**
 * The mailbox as raw facts, and the thread list derived from them. The server
 * sends a window of these facts and the list is computed from it with the same
 * code, so it can be recomputed as soon as the facts or the time change.
 */
import {followUpStatusAt, isListed, type FollowUp} from './follow_up.js';
import {groupThreads} from './grouping_rules.js';
import {hideUntilComparator, hideUntilFromRecord, isWhenIHaveTime, visibilityOf, type HideUntil, type ThreadKey} from './hide_until.js';
import {isInInbox, isStarred} from './labels.js';
import type {ReadonlyGroupingRulesConfig} from './types/grouping_rules.js';
import type {PersonDto, ThreadGroupDto, ThreadSummaryDto} from './types/thread.js';

/** What is known about a thread, apart from its hide-until; none of it depends on the time. */
export interface MailboxThread {
	readonly threadId: string;
	readonly senders: ReadonlyArray<Readonly<PersonDto>>;
	readonly receivers: ReadonlyArray<Readonly<PersonDto>>;
	readonly lastUpdated: number;
	/** See ThreadSummaryDto. */
	readonly lastReceived: number | null;
	readonly subject: string;
	readonly snippet: string | null;
	readonly messageIds: readonly string[];
	readonly labelIds: readonly string[];
	readonly totalTimeToReadSeconds: number;
	readonly recentMessageReadTimeSeconds: number;
	readonly followUp: FollowUp;
}

/** The hide-until of a thread that was hidden. */
export type SetHideUntil = Exclude<HideUntil, {readonly type: 'none'}>;

export interface MailboxBundle {
	readonly bundleId: string;
	readonly threadIds: readonly string[];
	readonly createdAt: number;
}

export interface Mailbox {
	readonly threads: readonly MailboxThread[];
	/** By threadId; a thread without one was never hidden. */
	readonly hideUntils: Readonly<Record<string, SetHideUntil>>;
	readonly bundles: readonly MailboxBundle[];
	readonly groupingRules: ReadonlyGroupingRulesConfig;
}

type HideUntilFor = (thread: ThreadKey) => HideUntil;

export function hideUntilLookup(hideUntils: Readonly<Record<string, HideUntil>>): HideUntilFor {
	const neverHidden = hideUntilFromRecord(undefined);
	// hasOwn, so an id such as "constructor" doesn't find an Object property.
	return ({threadId}) => (Object.hasOwn(hideUntils, threadId) ? hideUntils[threadId] : neverHidden);
}

/**
 * The threads that show in the list as of `now`, in no particular order: those
 * that are listed (see isListed) and not hidden until later.
 */
export function listedThreads(threads: readonly MailboxThread[], hideUntilFor: HideUntilFor, now: number): ThreadSummaryDto[] {
	return threads.flatMap(({followUp, ...thread}): ThreadSummaryDto[] => {
		const status = followUpStatusAt(followUp, now);
		if (!isListed(isInInbox(thread), status)) {
			return [];
		}
		const hideUntil = hideUntilFor(thread);
		const visibility = visibilityOf(hideUntil, thread, now);
		if (visibility === 'hidden') {
			return [];
		}
		return [{
			...thread,
			type: 'thread',
			visibility,
			isWhenIHaveTime: isWhenIHaveTime(hideUntil),
			awaitingReply: status.kind === 'raised',
			starred: isStarred(thread),
		}];
	});
}

export interface ThreadListView {
	readonly groups: readonly ThreadGroupDto[];
	/** Every listed thread, including those that don't fit in any group's rows. */
	readonly listedThreadIds: ReadonlySet<string>;
}

/**
 * The grouped thread list as of `now`, with every starred row and at most
 * maxUnstarredPerGroup others in each group. The "when I have time" threads are
 * in the shuffle of the hour of shuffledAt.
 */
export function threadListViewOf(mailbox: Mailbox, now: number, maxUnstarredPerGroup: number, shuffledAt: number = now): ThreadListView {
	const hideUntilFor = hideUntilLookup(mailbox.hideUntils);
	const threads = listedThreads(mailbox.threads, hideUntilFor, now);
	const groups = groupThreads(
		threads,
		mailbox.bundles,
		mailbox.groupingRules,
		hideUntilComparator(hideUntilFor, shuffledAt),
		maxUnstarredPerGroup,
	);
	return {groups, listedThreadIds: new Set(threads.map((thread) => thread.threadId))};
}

/** The groups of threadListViewOf. */
export function mailboxView(mailbox: Mailbox, now: number, maxUnstarredPerGroup: number): readonly ThreadGroupDto[] {
	return threadListViewOf(mailbox, now, maxUnstarredPerGroup).groups;
}

/** The threads of the groups' rows, bundle members included, in display order; one in several groups repeats. */
export function threadIdsOfGroups(groups: readonly ThreadGroupDto[]): string[] {
	return groups
		.flatMap((group) => group.items)
		.flatMap((item) => (item.type === 'bundle' ? item.threadIds : [item.threadId]));
}

/** threadIds plus every thread bundled with any of them. */
function withBundleMates(threadIds: ReadonlySet<string>, bundles: readonly MailboxBundle[]): ReadonlySet<string> {
	const expanded = new Set([
		...threadIds,
		...bundles.filter((bundle) => bundle.threadIds.some((id) => threadIds.has(id))).flatMap((bundle) => bundle.threadIds),
	]);
	// Repeats in case a thread is in several bundles.
	return expanded.size === threadIds.size ? expanded : withBundleMates(expanded, bundles);
}

/**
 * The part of the mailbox worth sending to a client:
 * - the threads in every group's starred items and its top unstarredPerGroup
 *   others, as of `now`;
 * - the threads that start to show, or are raised by the follow-up reminder,
 *   within lookaheadMs;
 * - the bundle-mates of both, so that bundles stay whole.
 *
 * For any maxUnstarredPerGroup up to unstarredPerGroup, mailboxView of the
 * result equals mailboxView of the whole mailbox as of the same `now`.
 */
export function mailboxWindow(
	mailbox: Mailbox,
	now: number,
	{unstarredPerGroup, lookaheadMs}: {unstarredPerGroup: number; lookaheadMs: number},
): Mailbox {
	const later = now + lookaheadMs;
	const hideUntilFor = hideUntilLookup(mailbox.hideUntils);

	const {groups, listedThreadIds: listedNow} = threadListViewOf(mailbox, now, unstarredPerGroup);
	const topThreadIds = threadIdsOfGroups(groups);
	const startingToShow = listedThreads(mailbox.threads, hideUntilFor, later)
		.map((thread) => thread.threadId)
		.filter((threadId) => !listedNow.has(threadId));
	const comingDue = mailbox.threads
		.filter(({followUp}) => followUpStatusAt(followUp, now).kind !== 'raised' && followUpStatusAt(followUp, later).kind === 'raised')
		.map((thread) => thread.threadId);

	const included = withBundleMates(new Set([...topThreadIds, ...startingToShow, ...comingDue]), mailbox.bundles);
	const threads = mailbox.threads.filter((thread) => included.has(thread.threadId));
	return {
		threads,
		hideUntils: Object.fromEntries(threads.flatMap(({threadId}) => (
			Object.hasOwn(mailbox.hideUntils, threadId) ? [[threadId, mailbox.hideUntils[threadId]] as const] : []
		))),
		bundles: mailbox.bundles.filter((bundle) => bundle.threadIds.some((id) => included.has(id))),
		groupingRules: mailbox.groupingRules,
	};
}
