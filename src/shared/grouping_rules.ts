import type {ThreadSortInfo} from './hide_until.js';
import {isInInbox} from './labels.js';
import type {BundleDto} from './types/bundle.js';
import {AWAITING_REPLY_GROUP, groupLabelsFor, STARRED_GROUP, WHEN_I_HAVE_TIME_SUFFIX, type ReadonlyGroupingRule, type ReadonlyGroupingRulesConfig, type SortType} from './types/grouping_rules.js';
import type {ThreadSummaryDto, BundleSummaryDto, ThreadRowItem, ThreadGroupDto} from './types/thread.js';

const VISIBILITY_PRIORITY: Record<ThreadSummaryDto['visibility'], number> = {
	'updated': 5,
	'visible': 4,
	'when-i-have-time': 3,
	'stale': 2,
	'hidden': 1,
};

/**
 * The member a bundle stands in for: the most recently updated of those with
 * the most prominent visibility. memberThreads must not be empty.
 */
function representativeMember(memberThreads: readonly ThreadSummaryDto[]): ThreadSummaryDto {
	return memberThreads.reduce((best, thread) => {
		const priorityDifference = VISIBILITY_PRIORITY[thread.visibility] - VISIBILITY_PRIORITY[best.visibility];
		return priorityDifference > 0 || (priorityDifference === 0 && thread.lastUpdated > best.lastUpdated) ? thread : best;
	});
}

export function computeBundleVisibility(memberThreads: readonly ThreadSummaryDto[]): ThreadSummaryDto['visibility'] {
	return representativeMember(memberThreads).visibility;
}

export function buildBundleSummary(bundle: BundleDto, memberThreads: readonly ThreadSummaryDto[]): BundleSummaryDto {
	const allSenders = memberThreads.flatMap((t) => t.senders);
	const seenEmails = new Set<string>();
	const dedupedSenders = allSenders.filter((s) => {
		if (!s.email) return true;
		if (seenEmails.has(s.email)) return false;
		seenEmails.add(s.email);
		return true;
	});
	const latestThread = memberThreads.reduce((latest, t) => t.lastUpdated > latest.lastUpdated ? t : latest, memberThreads[0]);
	const lastUpdated = latestThread.lastUpdated;
	const visibility = computeBundleVisibility(memberThreads);
	const totalTimeToReadSeconds = memberThreads.reduce((sum, t) => sum + t.totalTimeToReadSeconds, 0);
	return {
		type: 'bundle',
		bundleId: bundle.bundleId,
		threadIds: bundle.threadIds,
		senders: dedupedSenders,
		lastUpdated,
		subject: latestThread.subject,
		snippet: latestThread.snippet,
		visibility,
		isWhenIHaveTime: visibility === 'when-i-have-time',
		threadCount: memberThreads.length,
		memberThreads,
		totalTimeToReadSeconds,
		recentMessageReadTimeSeconds: latestThread.recentMessageReadTimeSeconds,
		awaitingReply: memberThreads.some((thread) => thread.awaitingReply),
		starred: memberThreads.some((thread) => thread.starred),
	};
}

export function threadMatchesRule(thread: ThreadSummaryDto, rule: ReadonlyGroupingRule): boolean {
	return rule.conditions.some((condition) => {
		switch (condition.type) {
			case 'sender_name':
				return thread.senders.some((sender) =>
					sender.name && sender.name.includes(condition.value)
				);
			case 'sender_email':
				return thread.senders.some((sender) =>
					sender.email && sender.email.includes(condition.value)
				);
			case 'subject':
				return Boolean(thread.subject && thread.subject.includes(condition.value));
			default:
				return false;
		}
	});
}

function itemMatchesRule(item: ThreadRowItem, rule: ReadonlyGroupingRule): boolean {
	if (item.type !== 'bundle') {
		return threadMatchesRule(item, rule);
	}
	// A bundle matches if any of its member threads matches.
	return item.memberThreads.some((thread) => threadMatchesRule(thread, rule));
}

/** Starred items first; 0 if both or neither are starred. */
function starredFirst(a: ThreadRowItem, b: ThreadRowItem): number {
	return Number(b.starred) - Number(a.starred);
}

/**
 * What the hide-until comparator ranks an item by. Hide-untils are recorded
 * per thread, never per bundle, so a bundle ranks as its representative member,
 * but is starred when any member is.
 */
function sortKeyOf(item: ThreadRowItem): ThreadSortInfo {
	const {threadId, lastUpdated, lastReceived} = item.type === 'bundle' ? representativeMember(item.memberThreads) : item;
	return {threadId, lastUpdated, lastReceived, starred: item.starred};
}

/**
 * Whether the item shows in its usual groups. Only threads awaiting a reply
 * are listed without being in the inbox, and those show just in "Awaiting
 * reply"; a bundle shows in its usual groups while any member is in the inbox.
 */
function showsInUsualGroups(item: ThreadRowItem): boolean {
	const threadShowsInUsualGroups = (thread: ThreadSummaryDto): boolean => !thread.awaitingReply || isInInbox(thread);
	return item.type === 'bundle' ? item.memberThreads.some(threadShowsInUsualGroups) : threadShowsInUsualGroups(item);
}

/**
 * Whether the item belongs in "Starred": it is a starred thread that isn't
 * "when I have time", or a bundle with such a member. A bundle is judged by its
 * members, as one deferred member can rank above an old starred one that never
 * was, and so make the whole bundle "when I have time".
 */
function showsInStarredGroup(item: ThreadRowItem): boolean {
	const members = item.type === 'bundle' ? item.memberThreads : [item];
	return members.some((thread) => thread.starred && thread.visibility !== 'when-i-have-time');
}

/** The starred items, then the first maxUnstarred of the others, each in their original order. */
function starredThenFirstUnstarred(items: readonly ThreadRowItem[], maxUnstarred: number): ThreadRowItem[] {
	return [...items.filter((item) => item.starred), ...items.filter((item) => !item.starred).slice(0, maxUnstarred)];
}

export function groupThreads(
	threads: readonly ThreadSummaryDto[],
	bundles: readonly BundleDto[] = [],
	groupingRules: ReadonlyGroupingRulesConfig,
	hideUntilComparator: (a: ThreadSortInfo, b: ThreadSortInfo) => number,
	maxUnstarredPerGroup: number = Infinity,
): ThreadGroupDto[] {
	function itemComparator(a: ThreadRowItem, b: ThreadRowItem): number {
		return hideUntilComparator(sortKeyOf(a), sortKeyOf(b));
	}
	const groupedItems = new Map<string, ThreadRowItem[]>();

	// Build a set of all bundled thread IDs so we can exclude them from solo display
	const bundledThreadIds = new Set<string>();
	for (const bundle of bundles) {
		for (const tid of bundle.threadIds) {
			bundledThreadIds.add(tid);
		}
	}

	// Build a lookup map for threads by ID
	const threadById = new Map<string, ThreadSummaryDto>();
	for (const thread of threads) {
		threadById.set(thread.threadId, thread);
	}

	// Build bundle summary items
	const bundleItems: BundleSummaryDto[] = [];
	for (const bundle of bundles) {
		const memberThreads = bundle.threadIds
			.map((id) => threadById.get(id))
			.filter((t): t is ThreadSummaryDto => t !== undefined);
		if (memberThreads.length > 0) {
			bundleItems.push(buildBundleSummary(bundle, memberThreads));
		}
	}

	// Filter out bundled threads from solo thread list
	const soloThreads = threads.filter((t) => !bundledThreadIds.has(t.threadId));

	// Combine solo threads and bundle items into a single list of row items
	// Sorted before grouping, so each group lists its items by relevance, and the
	// groups are in the order of their most relevant items, never of less relevant
	// ones (see mailboxWindow). That item needn't be a group's first row: a starred
	// thread back from "Later" shows at the top without moving its group down.
	const allItems: ThreadRowItem[] = [...soloThreads, ...bundleItems].sort(itemComparator);

	allItems.forEach((item) => {
		const matchedRuleNames = groupingRules.rules.filter((rule) => itemMatchesRule(item, rule)).map((rule) => rule.name);
		const usualLabels = showsInUsualGroups(item)
			? [...(showsInStarredGroup(item) ? [STARRED_GROUP] : []), ...groupLabelsFor(item.visibility === 'when-i-have-time', matchedRuleNames)]
			: [];
		// A rule may share a name with "Starred" or "Awaiting reply"; list the item there once.
		new Set([...usualLabels, ...(item.awaitingReply ? [AWAITING_REPLY_GROUP] : [])]).forEach((key) => {
			const items = groupedItems.get(key);
			if (items === undefined) {
				groupedItems.set(key, [item]);
			} else {
				items.push(item);
			}
		});
	});

	const orderedGroupThreads: ThreadGroupDto[] = [...groupedItems].map(([group, items]) => {
		let sortType: SortType = 'mostRecent';
		for (const rule of groupingRules.rules) {
			if (rule.name === group || (group.endsWith(WHEN_I_HAVE_TIME_SUFFIX) && rule.name === group.replace(WHEN_I_HAVE_TIME_SUFFIX, ''))) {
				sortType = rule.sortType || 'mostRecent';
				break;
			}
		}

		// Every group gets its own quota of the most relevant items, so a flood of
		// mail in one group can't crowd the others out. Starred items don't count
		// towards it, so they can't crowd out the rest of their group either.
		const mostRelevantItems = starredThenFirstUnstarred(items, maxUnstarredPerGroup);
		const sortedItems = sortType === 'shortest'
			? mostRelevantItems.sort((a, b) => starredFirst(a, b) || a.totalTimeToReadSeconds - b.totalTimeToReadSeconds)
			: mostRelevantItems;

		return {label: group, items: sortedItems};
	});

	const groupPriority: Record<string, number> = {};
	groupingRules.rules.forEach((rule) => {
		groupPriority[rule.name] = rule.priority;
	});

	// "Starred" comes first, then groups without a rule priority (such as
	// "Others"), then "Awaiting reply", then the rules' groups by priority.
	const sectionOf = (label: string): number => (
		label === STARRED_GROUP ? -1 : label === AWAITING_REPLY_GROUP ? 1 : Object.hasOwn(groupPriority, label) ? 2 : 0
	);
	orderedGroupThreads.sort((groupA, groupB) => {
		const labelA = groupA.label.replace(WHEN_I_HAVE_TIME_SUFFIX, '');
		const labelB = groupB.label.replace(WHEN_I_HAVE_TIME_SUFFIX, '');
		const whenIHaveTimeA = labelA !== groupA.label;
		const whenIHaveTimeB = labelB !== groupB.label;
		if (whenIHaveTimeA && !whenIHaveTimeB) {
			return 1;
		}
		if (!whenIHaveTimeA && whenIHaveTimeB) {
			return -1;
		}
		if (sectionOf(labelA) !== sectionOf(labelB)) {
			return sectionOf(labelA) - sectionOf(labelB);
		}
		if (groupPriority[labelA]) {
			if (groupPriority[labelB]) {
				return groupPriority[labelA] - groupPriority[labelB];
			}
			return 1;
		}
		if (groupPriority[labelB]) {
			return -1;
		}
		return 0;
	});

	return orderedGroupThreads;
}
