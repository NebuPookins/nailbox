/** Builders for mailbox facts, shared by the tests of the thread list. */

export const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;
export const NOW = 500_000 * HOUR + 1234;

export function thread(threadId, overrides = {}) {
	return {
		threadId,
		senders: [{ name: `Sender ${threadId}`, email: `${threadId}@example.com` }],
		receivers: [],
		lastUpdated: NOW - HOUR,
		lastReceived: overrides.lastUpdated ?? NOW - HOUR,
		subject: `Subject ${threadId}`,
		snippet: null,
		messageIds: [`m-${threadId}`],
		labelIds: ['INBOX'],
		totalTimeToReadSeconds: 30,
		recentMessageReadTimeSeconds: 30,
		followUp: { kind: 'untracked' },
		...overrides,
	};
}

export function bundle(bundleId, threadIds) {
	return { bundleId, threadIds, createdAt: NOW - DAY };
}

export function mailbox(threads, { bundles = [], hideUntils = {}, rules = [] } = {}) {
	return { threads, bundles, hideUntils, groupingRules: { rules } };
}

export function rowId(item) {
	return item.type === 'bundle' ? item.bundleId : item.threadId;
}

/** [[group label, [row ids]]] */
export function shape(groups) {
	return groups.map((group) => [group.label, group.items.map(rowId)]);
}

export function rowIds(groups) {
	return groups.flatMap((group) => group.items.map(rowId));
}
