import test from 'node:test';
import assert from 'node:assert/strict';

import {
	initialThreadListState,
	changeConfirmed,
	changeFailed,
	changesStarted,
	pendingStarThreadIds,
	snapshotDiscarded,
	snapshotReceived,
	snapshotRequested,
	threadListView,
} from '../src/frontend/thread_list_state.js';
import { bundle, DAY, mailbox, NOW, rowIds, shape, thread } from './support/mailbox_fixtures.js';

/** Threads newer than the ones after them, so rows list in the given order. */
function threads(...ids) {
	return ids.map((id, index) => thread(id, { lastUpdated: NOW - 1000 - index }));
}

function changeStarted(state, id, action) {
	return changesStarted(state, [{ id, action }]);
}

function archive(...threadIds) {
	return { type: 'leave-inbox', threadIds, to: { kind: 'archive' } };
}

function star(threadId, starred) {
	return { type: 'set-starred', threadId, starred };
}

function groupsOf(state, now = NOW) {
	return threadListView(state, now).groups;
}

function visibleRowIds(state) {
	return rowIds(groupsOf(state));
}

/** Requests a snapshot and delivers it straight away. */
function receiveSnapshot(state, facts) {
	const [requested, requestedAt] = snapshotRequested(state);
	return snapshotReceived(requested, facts, requestedAt);
}

function loaded(facts) {
	return receiveSnapshot(initialThreadListState(), facts);
}

const AB = mailbox(threads('a', 'b'));

test('a snapshot requested before a removal was confirmed does not resurrect the thread', () => {
	let state = changeStarted(loaded(AB), 'r1', archive('a'));
	const [requested, requestedAt] = snapshotRequested(state);
	state = changeConfirmed(requested, 'r1');

	state = snapshotReceived(state, AB, requestedAt);

	assert.deepEqual(visibleRowIds(state), ['b']);
});

test('a snapshot received while a removal is in flight keeps the thread hidden', () => {
	let state = changeStarted(loaded(AB), 'r1', archive('a'));

	state = receiveSnapshot(state, AB);

	assert.deepEqual(visibleRowIds(state), ['b']);
});

test('a thread is hidden as soon as its removal starts', () => {
	assert.deepEqual(visibleRowIds(changeStarted(loaded(AB), 'r1', archive('a'))), ['b']);
});

test('a failed removal makes the row visible again', () => {
	let state = changeStarted(loaded(AB), 'r1', archive('a'));

	state = changeFailed(state, 'r1');

	assert.deepEqual(visibleRowIds(state), ['a', 'b']);
});

test('a confirmed removal stays hidden until a snapshot requested after the confirmation arrives', () => {
	let state = changeStarted(loaded(AB), 'r1', archive('a'));
	state = changeConfirmed(state, 'r1');
	assert.deepEqual(visibleRowIds(state), ['b']);

	// The server still lists the thread (e.g. it came back), and this snapshot is authoritative.
	state = receiveSnapshot(state, AB);

	assert.deepEqual(visibleRowIds(state), ['a', 'b']);
});

test('an older snapshot does not replace a newer one', () => {
	const [first, olderRequestedAt] = snapshotRequested(initialThreadListState());
	const [second, newerRequestedAt] = snapshotRequested(first);
	let state = snapshotReceived(second, mailbox(threads('new')), newerRequestedAt);

	state = snapshotReceived(state, mailbox(threads('old')), olderRequestedAt);

	assert.deepEqual(visibleRowIds(state), ['new']);
});

test('removing one of several bundled threads shrinks the bundle', () => {
	const facts = mailbox(threads('a', 'b', 'c'), { bundles: [bundle('g', ['a', 'b', 'c'])] });

	const state = changeStarted(loaded(facts), 'r1', archive('b'));

	const [row] = groupsOf(state)[0].items;
	assert.equal(row.type, 'bundle');
	assert.deepEqual(row.threadIds, ['a', 'c']);
	assert.equal(row.threadCount, 2);
	assert.deepEqual(row.memberThreads.map((member) => member.threadId), ['a', 'c']);
});

test('removing a bundled thread down to one remaining thread unbundles it', () => {
	const facts = mailbox(threads('a', 'b'), { bundles: [bundle('g', ['a', 'b'])] });

	const state = changeStarted(loaded(facts), 'r1', archive('b'));

	const [row] = groupsOf(state)[0].items;
	assert.equal(row.type, 'thread');
	assert.equal(row.threadId, 'a');
});

test('removing every member of a bundle hides the bundle row', () => {
	const facts = mailbox(threads('a', 'b', 'c'), { bundles: [bundle('g', ['a', 'b'])] });

	const state = changeStarted(loaded(facts), 'r1', archive('a', 'b'));

	assert.deepEqual(visibleRowIds(state), ['c']);
});

test('groups left empty by a removal are dropped', () => {
	const state = changeStarted(loaded(mailbox(threads('a'))), 'r1', archive('a'));

	assert.deepEqual(groupsOf(state), []);
});

test('there is nothing to show before the first snapshot arrives', () => {
	assert.deepEqual(groupsOf(initialThreadListState()), []);
});

test('removing a thread that appears in several groups hides it from all of them', () => {
	const rules = [
		{ name: 'Work', priority: 1, sortType: 'mostRecent', conditions: [{ type: 'subject', value: 'work' }] },
		{ name: 'Bills', priority: 2, sortType: 'mostRecent', conditions: [{ type: 'subject', value: 'bill' }] },
	];
	const facts = mailbox([
		thread('a', { subject: 'work bill', lastUpdated: NOW - 1 }),
		thread('b', { subject: 'work', lastUpdated: NOW - 2 }),
		thread('c', { subject: 'bill', lastUpdated: NOW - 3 }),
	], { rules });

	const state = changeStarted(loaded(facts), 'r1', archive('a'));

	assert.deepEqual(shape(groupsOf(state)), [['Work', ['b']], ['Bills', ['c']]]);
});

function rowFor(state, threadId) {
	return groupsOf(state).flatMap((group) => group.items).find((item) => item.type !== 'bundle' && item.threadId === threadId);
}

function starred(state, threadId) {
	return rowFor(state, threadId).starred;
}

function starPending(state, threadId) {
	return pendingStarThreadIds(state).has(threadId);
}

const STARRED = { labelIds: ['INBOX', 'STARRED'] };

test('an optimistic star shows while the request is in flight and is marked pending', () => {
	const state = changeStarted(loaded(AB), 's1', star('a', true));

	assert.equal(starred(state, 'a'), true);
	assert.equal(starPending(state, 'a'), true);
	assert.equal(starred(state, 'b'), false);
	assert.equal(starPending(state, 'b'), false);
});

test('a failed star change reverts to the snapshot and is no longer pending', () => {
	let state = changeStarted(loaded(mailbox([thread('a', STARRED)])), 's1', star('a', false));
	assert.equal(starred(state, 'a'), false);

	state = changeFailed(state, 's1');

	assert.equal(starred(state, 'a'), true);
	assert.equal(starPending(state, 'a'), false);
});

test('a confirmed star change is no longer pending and survives stale snapshots', () => {
	const facts = mailbox([thread('a')]);
	let state = changeStarted(loaded(facts), 's1', star('a', true));
	const [requested, requestedAt] = snapshotRequested(state);
	state = changeConfirmed(requested, 's1');

	assert.equal(starPending(state, 'a'), false);
	state = snapshotReceived(state, facts, requestedAt);

	assert.equal(starred(state, 'a'), true);
	assert.equal(starPending(state, 'a'), false);
});

test('a snapshot requested after confirmation wins over the star change', () => {
	let state = changeStarted(loaded(mailbox([thread('a')])), 's1', star('a', true));
	state = changeConfirmed(state, 's1');

	state = receiveSnapshot(state, mailbox([thread('a')]));

	assert.equal(starred(state, 'a'), false);
});

test('a later star change on the same thread wins over an earlier one', () => {
	let state = changeStarted(loaded(mailbox([thread('a')])), 's1', star('a', true));
	state = changeConfirmed(state, 's1');
	state = changeStarted(state, 's2', star('a', false));

	assert.equal(starred(state, 'a'), false);
});

test('a star change on a bundle member updates the bundle star', () => {
	const facts = mailbox([thread('a'), thread('b', STARRED)], { bundles: [bundle('g', ['a', 'b'])] });
	const bundleRow = (state) => groupsOf(state)[0].items[0];
	let state = changeStarted(loaded(facts), 's1', star('b', false));
	assert.equal(bundleRow(state).starred, false);
	assert.deepEqual(bundleRow(state).memberThreads.map((t) => t.starred), [false, false]);

	state = changeFailed(state, 's1');
	state = changeStarted(state, 's2', star('a', true));

	assert.equal(bundleRow(state).starred, true);
	assert.deepEqual(bundleRow(state).memberThreads.map((t) => t.starred), [true, true]);
});

test('star changes and removals apply together', () => {
	let state = changeStarted(loaded(AB), 'r1', archive('a'));
	state = changeStarted(state, 's1', star('b', true));

	assert.deepEqual([...new Set(visibleRowIds(state))], ['b']);
	assert.equal(starred(state, 'b'), true);
});

test('a bundle is no longer starred once its only starred member is removed', () => {
	const facts = mailbox([thread('a'), thread('b', STARRED), thread('c')], { bundles: [bundle('g', ['a', 'b', 'c'])] });

	const state = changeStarted(loaded(facts), 'r1', archive('b'));

	assert.equal(groupsOf(state)[0].items[0].starred, false);
});

test('a removed row\'s replacement shows at once', () => {
	const facts = mailbox(threads(...Array.from({ length: 12 }, (_, index) => `t${index}`)));

	const state = changeStarted(loaded(facts), 'r1', archive('t3'));

	assert.deepEqual(visibleRowIds(state), ['t0', 't1', 't2', 't4', 't5', 't6', 't7', 't8', 't9', 't10']);
});

test('a hidden thread reappears once its time passes', () => {
	const state = changeStarted(loaded(AB), 'h1', {
		type: 'hide',
		threadIds: ['a'],
		hideUntil: { type: 'timestamp', value: NOW + DAY, hiddenOn: NOW },
	});

	assert.deepEqual(rowIds(groupsOf(state)), ['b']);
	assert.deepEqual(rowIds(groupsOf(state, NOW + DAY + 1)).toSorted(), ['a', 'b']);
});

test('discarding the snapshot leaves nothing to show, and a later one shows without the old actions', () => {
	let state = changeStarted(loaded(AB), 'r1', archive('a'));

	state = snapshotDiscarded(state);
	assert.deepEqual(groupsOf(state), []);

	assert.deepEqual(visibleRowIds(receiveSnapshot(state, AB)), ['a', 'b']);
});
