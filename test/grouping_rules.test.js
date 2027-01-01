import test from 'node:test';
import assert from 'node:assert/strict';

import { getEmailGroupingRules } from '../src/server/domain/grouping_rules.js';
import { groupThreads, threadMatchesRule } from '../src/shared/grouping_rules.js';

test('getEmailGroupingRules returns empty rules when config is missing them', () => {
	assert.deepEqual(getEmailGroupingRules({}), {rules: []});
});

test('threadMatchesRule matches sender email and subject conditions', () => {
	const thread = {
		senders: [{name: 'Alice', email: 'alice@example.com'}],
		subject: 'Quarterly report',
	};
	assert.equal(threadMatchesRule(thread, {
		conditions: [{type: 'sender_email', value: '@example.com'}],
	}), true);
	assert.equal(threadMatchesRule(thread, {
		conditions: [{type: 'subject', value: 'report'}],
	}), true);
});

test('groupThreads matches a bundle when any of its member threads match a rule', () => {
	const threadA = {
		threadId: 'a',
		senders: [{name: 'Alice', email: 'alice@elsewhere.com'}],
		subject: 'Lunch plans',
		visibility: 'updated',
		totalTimeToReadSeconds: 10,
		lastUpdated: 1,
	};
	const threadB = {
		threadId: 'b',
		senders: [{name: 'Bob', email: 'bob@work.com'}],
		subject: 'Status update',
		visibility: 'updated',
		totalTimeToReadSeconds: 20,
		lastUpdated: 2,
	};
	const groups = groupThreads(
		[threadA, threadB],
		[{bundleId: 'bundle-1', threadIds: ['a', 'b']}],
		{
			rules: [{
				name: 'Work',
				priority: 10,
				sortType: 'mostRecent',
				conditions: [{type: 'sender_email', value: '@work.com'}],
			}],
		},
		(a, b) => b.lastUpdated - a.lastUpdated,
	);

	assert.equal(groups.length, 1);
	assert.equal(groups[0].label, 'Work');
	assert.equal(groups[0].items.length, 1);
	assert.equal(groups[0].items[0].type, 'bundle');
	assert.equal(groups[0].items[0].bundleId, 'bundle-1');
});

test('groupThreads matches a bundle by subject when any member thread subject matches', () => {
	const threadA = {
		threadId: 'a',
		senders: [{name: 'Alice', email: 'alice@elsewhere.com'}],
		subject: 'Quarterly report',
		visibility: 'updated',
		totalTimeToReadSeconds: 10,
		lastUpdated: 1,
	};
	const threadB = {
		threadId: 'b',
		senders: [{name: 'Bob', email: 'bob@elsewhere.com'}],
		subject: 'Lunch plans',
		visibility: 'updated',
		totalTimeToReadSeconds: 20,
		lastUpdated: 2,
	};
	const groups = groupThreads(
		[threadA, threadB],
		[{bundleId: 'bundle-1', threadIds: ['a', 'b']}],
		{
			rules: [{
				name: 'Reports',
				priority: 10,
				sortType: 'mostRecent',
				conditions: [{type: 'subject', value: 'report'}],
			}],
		},
		(a, b) => b.lastUpdated - a.lastUpdated,
	);

	assert.equal(groups.length, 1);
	assert.equal(groups[0].label, 'Reports');
	assert.equal(groups[0].items[0].type, 'bundle');
});

test('groupThreads does not match a bundle when no member thread matches the rule', () => {
	const threadA = {
		threadId: 'a',
		senders: [{name: 'Alice', email: 'alice@elsewhere.com'}],
		subject: 'Lunch plans',
		visibility: 'updated',
		totalTimeToReadSeconds: 10,
		lastUpdated: 1,
	};
	const threadB = {
		threadId: 'b',
		senders: [{name: 'Bob', email: 'bob@elsewhere.com'}],
		subject: 'Quick chat',
		visibility: 'updated',
		totalTimeToReadSeconds: 20,
		lastUpdated: 2,
	};
	const groups = groupThreads(
		[threadA, threadB],
		[{bundleId: 'bundle-1', threadIds: ['a', 'b']}],
		{
			rules: [{
				name: 'Work',
				priority: 10,
				sortType: 'mostRecent',
				conditions: [{type: 'sender_email', value: '@work.com'}],
			}],
		},
		(a, b) => b.lastUpdated - a.lastUpdated,
	);

	assert.equal(groups.length, 1);
	assert.equal(groups[0].label, 'Others');
	assert.equal(groups[0].items[0].type, 'bundle');
});

test('groupThreads groups matching threads and preserves shortest-first sorting', () => {
	const groups = groupThreads(
		[
			{
				threadId: '1',
				senders: [{name: 'Alice', email: 'alice@example.com'}],
				subject: 'Alpha',
				visibility: 'updated',
				totalTimeToReadSeconds: 40,
				lastUpdated: 2,
			},
			{
				threadId: '2',
				senders: [{name: 'Bob', email: 'bob@example.com'}],
				subject: 'Beta',
				visibility: 'updated',
				totalTimeToReadSeconds: 10,
				lastUpdated: 1,
			},
		],
		[],
		{
			rules: [{
				name: 'Important',
				priority: 10,
				sortType: 'shortest',
				conditions: [{type: 'sender_email', value: '@example.com'}],
			}],
		},
		(a, b) => b.lastUpdated - a.lastUpdated,
	);

	assert.equal(groups.length, 1);
	assert.equal(groups[0].label, 'Important');
	assert.deepEqual(groups[0].items.filter((item) => item.type !== 'bundle').map((item) => item.threadId), ['2', '1']);
});

function thread(overrides) {
	return {
		type: 'thread',
		senders: [],
		subject: 'quick',
		visibility: 'updated',
		totalTimeToReadSeconds: 0,
		lastUpdated: 0,
		starred: false,
		...overrides,
	};
}

function itemIdsOf(group) {
	return group.items.map((item) => item.type === 'bundle' ? item.bundleId : item.threadId);
}

test('groupThreads sorts bundles by their total read time in shortest-first groups', () => {
	const quickRule = {rules: [{name: 'Quick', priority: 10, sortType: 'shortest', conditions: [{type: 'subject', value: 'quick'}]}]};
	const groups = groupThreads(
		[
			thread({threadId: 'short', totalTimeToReadSeconds: 30}),
			thread({threadId: 'a', totalTimeToReadSeconds: 60}),
			thread({threadId: 'b', totalTimeToReadSeconds: 60}),
		],
		[{bundleId: 'long-bundle', threadIds: ['a', 'b']}],
		quickRule,
		() => 0,
	);

	assert.deepEqual(itemIdsOf(groups[0]), ['short', 'long-bundle']);
});

test('groupThreads ranks a bundle by the hide-untils of its member threads', () => {
	// Hide-untils are keyed by thread; 'hidden-a' and 'hidden-b' were hidden and
	// their snooze expired, so they rank below threads that were never hidden.
	const hiddenThreadIds = new Set(['hidden-a', 'hidden-b']);
	const comparator = (a, b) => {
		const rank = (key) => hiddenThreadIds.has(key.threadId) ? 1 : 0;
		return rank(a) - rank(b) || b.lastUpdated - a.lastUpdated;
	};
	const groups = groupThreads(
		[
			thread({threadId: 'hidden-a', visibility: 'visible', lastUpdated: 30}),
			thread({threadId: 'hidden-b', visibility: 'visible', lastUpdated: 20}),
			thread({threadId: 'fresh', lastUpdated: 10}),
		],
		[{bundleId: 'snoozed-bundle', threadIds: ['hidden-a', 'hidden-b']}],
		{rules: []},
		comparator,
	);

	assert.deepEqual(itemIdsOf(groups[0]), ['fresh', 'snoozed-bundle']);
});

test('groupThreads keeps a high priority group visible when a low priority group floods the inbox', () => {
	const rules = {
		rules: [
			{name: 'Work', priority: 1, sortType: 'mostRecent', conditions: [{type: 'subject', value: 'work'}]},
			{name: 'Promotions', priority: 2, sortType: 'mostRecent', conditions: [{type: 'subject', value: 'sale'}]},
		],
	};
	const promotions = Array.from({length: 50}, (_, i) => thread({threadId: `sale${i}`, subject: 'sale', lastUpdated: 100 + i}));
	const groups = groupThreads(
		[thread({threadId: 'old-work', subject: 'work', lastUpdated: 1}), ...promotions],
		[],
		rules,
		(a, b) => b.lastUpdated - a.lastUpdated,
		10,
	);

	assert.deepEqual(groups.map((group) => group.label), ['Work', 'Promotions']);
	assert.deepEqual(itemIdsOf(groups[0]), ['old-work']);
	assert.deepEqual(itemIdsOf(groups[1]), ['sale49', 'sale48', 'sale47', 'sale46', 'sale45', 'sale44', 'sale43', 'sale42', 'sale41', 'sale40']);
});

test('groupThreads fills a shortest-first group with its most recent items, then sorts them by read time', () => {
	const groups = groupThreads(
		[
			thread({threadId: 'newest-long', lastUpdated: 3, totalTimeToReadSeconds: 90}),
			thread({threadId: 'newer-short', lastUpdated: 2, totalTimeToReadSeconds: 10}),
			thread({threadId: 'oldest-shortest', lastUpdated: 1, totalTimeToReadSeconds: 1}),
		],
		[],
		{rules: [{name: 'Quick', priority: 1, sortType: 'shortest', conditions: [{type: 'subject', value: 'quick'}]}]},
		(a, b) => b.lastUpdated - a.lastUpdated,
		2,
	);

	assert.deepEqual(itemIdsOf(groups[0]), ['newer-short', 'newest-long']);
});

test('groupThreads counts a bundle as a single item toward the group limit', () => {
	const groups = groupThreads(
		[
			thread({threadId: 'a', lastUpdated: 5}),
			thread({threadId: 'b', lastUpdated: 4}),
			thread({threadId: 'c', lastUpdated: 3}),
			thread({threadId: 'd', lastUpdated: 2}),
		],
		[{bundleId: 'bundle', threadIds: ['a', 'b', 'c']}],
		{rules: []},
		(a, b) => b.lastUpdated - a.lastUpdated,
		2,
	);

	assert.deepEqual(itemIdsOf(groups[0]), ['bundle', 'd']);
});

test('groupThreads places a thread in every group whose rule it matches', () => {
	const thread = {
		threadId: 'a',
		senders: [{name: 'Alice', email: 'alice@work.com'}],
		subject: 'Invoice',
		visibility: 'updated',
		totalTimeToReadSeconds: 10,
		lastUpdated: 1,
	};
	const groups = groupThreads(
		[thread],
		[],
		{
			rules: [
				{name: 'Work', priority: 10, sortType: 'mostRecent', conditions: [{type: 'sender_email', value: '@work.com'}]},
				{name: 'Bills', priority: 20, sortType: 'mostRecent', conditions: [{type: 'subject', value: 'Invoice'}]},
				{name: 'Personal', priority: 30, sortType: 'mostRecent', conditions: [{type: 'sender_email', value: '@home.com'}]},
			],
		},
		(a, b) => b.lastUpdated - a.lastUpdated,
	);

	assert.deepEqual(groups.map((group) => group.label), ['Work', 'Bills']);
	assert.deepEqual(groups.map((group) => group.items.map((item) => item.threadId)), [['a'], ['a']]);
});

test('groupThreads places a thread in a rule\'s group once even when rules share a name', () => {
	const thread = {
		threadId: 'a',
		senders: [{name: 'Alice', email: 'alice@work.com'}],
		subject: 'Invoice',
		visibility: 'updated',
		totalTimeToReadSeconds: 10,
		lastUpdated: 1,
	};
	const groups = groupThreads(
		[thread],
		[],
		{
			rules: [
				{name: 'Work', priority: 10, sortType: 'mostRecent', conditions: [{type: 'sender_email', value: '@work.com'}]},
				{name: 'Work', priority: 10, sortType: 'mostRecent', conditions: [{type: 'subject', value: 'Invoice'}]},
			],
		},
		(a, b) => b.lastUpdated - a.lastUpdated,
	);

	assert.deepEqual(groups.map((group) => [group.label, group.items.length]), [['Work', 1]]);
});

const starredFirstComparator = (a, b) => Number(b.starred) - Number(a.starred) || b.lastUpdated - a.lastUpdated;

test('groupThreads shows starred items in a "Starred" group above every other group, and in their usual groups', () => {
	const groups = groupThreads(
		[
			thread({threadId: 'work', subject: 'work', lastUpdated: 3}),
			thread({threadId: 'starred-work', subject: 'work', lastUpdated: 1, starred: true}),
			thread({threadId: 'starred-other', subject: 'hi', lastUpdated: 2, starred: true}),
			thread({threadId: 'other', subject: 'hi', lastUpdated: 4}),
		],
		[],
		{rules: [{name: 'Work', priority: 1, sortType: 'mostRecent', conditions: [{type: 'subject', value: 'work'}]}]},
		starredFirstComparator,
	);

	assert.deepEqual(groups.map((group) => [group.label, itemIdsOf(group)]), [
		['Starred', ['starred-other', 'starred-work']],
		['Others', ['starred-other', 'other']],
		['Work', ['starred-work', 'work']],
	]);
});

test('groupThreads limits only the unstarred items of each group', () => {
	const starred = Array.from({length: 14}, (_, index) => thread({threadId: `starred${index}`, lastUpdated: 100 - index, starred: true}));
	const plain = Array.from({length: 12}, (_, index) => thread({threadId: `plain${index}`, lastUpdated: 200 - index}));

	const groups = groupThreads([...plain, ...starred], [], {rules: []}, starredFirstComparator, 10);

	const starredIds = starred.map((item) => item.threadId);
	assert.deepEqual(groups.map((group) => [group.label, itemIdsOf(group)]), [
		['Starred', starredIds],
		['Others', [...starredIds, ...plain.slice(0, 10).map((item) => item.threadId)]],
	]);
});

test('groupThreads puts starred items at the top of their group, even one that sorts below the limit', () => {
	const groups = groupThreads(
		[
			thread({threadId: 'new', lastUpdated: 3}),
			thread({threadId: 'cut', lastUpdated: 2}),
			thread({threadId: 'old-starred', lastUpdated: 1, starred: true}),
		],
		[],
		{rules: []},
		(a, b) => b.lastUpdated - a.lastUpdated,
		1,
	);

	assert.deepEqual(itemIdsOf(groups.find((group) => group.label === 'Others')), ['old-starred', 'new']);
});

test('groupThreads does not move a group down because of a starred item at its top that sorts lower', () => {
	const ruleFor = (name) => ({name, priority: 10, sortType: 'mostRecent', conditions: [{type: 'subject', value: name}]});
	const groups = groupThreads(
		[
			thread({threadId: 'newest', subject: 'A', lastUpdated: 3}),
			thread({threadId: 'middle', subject: 'B', lastUpdated: 2}),
			thread({threadId: 'old-starred', subject: 'A', lastUpdated: 1, starred: true}),
		],
		[],
		{rules: [ruleFor('B'), ruleFor('A')]},
		(a, b) => b.lastUpdated - a.lastUpdated,
	);

	assert.deepEqual(groups.map((group) => [group.label, itemIdsOf(group)]), [
		['Starred', ['old-starred']],
		['A', ['old-starred', 'newest']],
		['B', ['middle']],
	]);
});

test('groupThreads ranks a bundle with a starred member as starred', () => {
	const groups = groupThreads(
		[
			thread({threadId: 'newest', lastUpdated: 10}),
			thread({threadId: 'member-plain', lastUpdated: 2}),
			thread({threadId: 'member-starred', lastUpdated: 1, starred: true}),
		],
		[{bundleId: 'bundle', threadIds: ['member-plain', 'member-starred']}],
		{rules: []},
		starredFirstComparator,
	);

	const others = groups.find((group) => group.label === 'Others');
	assert.deepEqual(itemIdsOf(others), ['bundle', 'newest']);
});

test('groupThreads lists a starred bundle in the "Starred" group', () => {
	const groups = groupThreads(
		[thread({threadId: 'a'}), thread({threadId: 'b', starred: true})],
		[{bundleId: 'bundle', threadIds: ['a', 'b']}],
		{rules: []},
		() => 0,
	);

	assert.deepEqual(groups.map((group) => [group.label, itemIdsOf(group)]), [['Starred', ['bundle']], ['Others', ['bundle']]]);
});

test('groupThreads shows a starred "when I have time" thread at the top of its "When I Have Time" group, not in "Starred"', () => {
	const comparator = (a, b) => Number(b.starred) - Number(a.starred);
	const groups = groupThreads(
		[
			thread({threadId: 'deferred', visibility: 'when-i-have-time'}),
			thread({threadId: 'deferred-starred', visibility: 'when-i-have-time', starred: true}),
		],
		[],
		{rules: []},
		comparator,
	);

	assert.deepEqual(groups.map((group) => [group.label, itemIdsOf(group)]), [
		['Others - When I Have Time', ['deferred-starred', 'deferred']],
	]);
});

test('groupThreads lists a bundle in "Starred" for a starred member that is not "when I have time", even if the bundle is', () => {
	const groups = groupThreads(
		[
			thread({threadId: 'old-starred', visibility: 'stale', starred: true}),
			thread({threadId: 'deferred', visibility: 'when-i-have-time'}),
		],
		[{bundleId: 'bundle', threadIds: ['old-starred', 'deferred']}],
		{rules: []},
		() => 0,
	);

	assert.deepEqual(groups.map((group) => [group.label, itemIdsOf(group)]), [
		['Starred', ['bundle']],
		['Others - When I Have Time', ['bundle']],
	]);
});

test('groupThreads keeps a bundle whose only starred member is "when I have time" out of "Starred"', () => {
	const groups = groupThreads(
		[
			thread({threadId: 'deferred-starred', visibility: 'when-i-have-time', starred: true}),
			thread({threadId: 'old', visibility: 'stale'}),
		],
		[{bundleId: 'bundle', threadIds: ['deferred-starred', 'old']}],
		{rules: []},
		() => 0,
	);

	assert.deepEqual(groups.map((group) => [group.label, itemIdsOf(group)]), [
		['Others - When I Have Time', ['bundle']],
	]);
});

test('groupThreads sorts shortest-first groups starred first, then by read time', () => {
	const groups = groupThreads(
		[
			thread({threadId: 'short', totalTimeToReadSeconds: 10}),
			thread({threadId: 'long-starred', totalTimeToReadSeconds: 90, starred: true}),
			thread({threadId: 'short-starred', totalTimeToReadSeconds: 20, starred: true}),
			thread({threadId: 'long', totalTimeToReadSeconds: 80}),
		],
		[],
		{rules: [{name: 'Quick', priority: 1, sortType: 'shortest', conditions: [{type: 'subject', value: 'quick'}]}]},
		() => 0,
	);

	const quick = groups.find((group) => group.label === 'Quick');
	assert.deepEqual(itemIdsOf(quick), ['short-starred', 'long-starred', 'short', 'long']);
});

test('groupThreads lists a starred thread once when a rule is also named "Starred"', () => {
	const groups = groupThreads(
		[thread({threadId: 'a', subject: 'quick', starred: true})],
		[],
		{rules: [{name: 'Starred', priority: 1, sortType: 'mostRecent', conditions: [{type: 'subject', value: 'quick'}]}]},
		() => 0,
	);

	assert.deepEqual(groups.map((group) => [group.label, itemIdsOf(group)]), [['Starred', ['a']]]);
});
