import test from 'node:test';
import assert from 'node:assert/strict';

import {
	initialThreadListState,
	changeConfirmed,
	changeFailed,
	changeStarted,
	pendingStarThreadIds,
	snapshotReceived,
	snapshotRequested,
	visibleGroups,
} from '../src/frontend/thread_list_state.js';

function makeThread(threadId, lastUpdated = 1, starred = false) {
	return {
		type: 'thread',
		threadId,
		senders: [{ name: `Sender ${threadId}`, email: `${threadId}@example.com` }],
		receivers: [],
		lastUpdated,
		subject: `Subject ${threadId}`,
		snippet: `Snippet ${threadId}`,
		messageIds: [`m-${threadId}`],
		labelIds: ['INBOX'],
		visibility: 'updated',
		totalTimeToReadSeconds: 30,
		recentMessageReadTimeSeconds: 30,
		awaitingReply: false,
		starred,
	};
}

function makeBundle(bundleId, threads) {
	return {
		type: 'bundle',
		bundleId,
		threadIds: threads.map((thread) => thread.threadId),
		senders: [],
		lastUpdated: 30,
		subject: 'Bundle subject',
		snippet: 'Bundle snippet',
		visibility: 'updated',
		threadCount: threads.length,
		memberThreads: threads,
		starred: threads.some((t) => t.starred),
		totalTimeToReadSeconds: 30,
		recentMessageReadTimeSeconds: 30,
	};
}

function groupOf(...items) {
	return [{ label: 'Inbox', items }];
}

function visibleRowIds(state) {
	return visibleGroups(state).flatMap((group) => group.items.map((item) => (
		item.type === 'bundle' ? item.bundleId : item.threadId
	)));
}

/** Requests a snapshot and delivers it straight away. */
function receiveSnapshot(state, groups) {
	const [requested, requestedAt] = snapshotRequested(state);
	return snapshotReceived(requested, groups, requestedAt);
}

const thread = { kind: 'thread', threadId: 'a' };

test('a snapshot requested before a removal was confirmed does not resurrect the thread', () => {
	let state = receiveSnapshot(initialThreadListState(), groupOf(makeThread('a'), makeThread('b')));
	state = changeStarted(state, 'r1', { kind: 'remove', target: thread });
	const [requested, requestedAt] = snapshotRequested(state);
	state = changeConfirmed(requested, 'r1');

	state = snapshotReceived(state, groupOf(makeThread('a'), makeThread('b')), requestedAt);

	assert.deepEqual(visibleRowIds(state), ['b']);
});

test('a snapshot received while a removal is in flight keeps the thread hidden', () => {
	let state = receiveSnapshot(initialThreadListState(), groupOf(makeThread('a'), makeThread('b')));
	state = changeStarted(state, 'r1', { kind: 'remove', target: thread });

	state = receiveSnapshot(state, groupOf(makeThread('a'), makeThread('b')));

	assert.deepEqual(visibleRowIds(state), ['b']);
});

test('a thread is hidden as soon as its removal starts', () => {
	let state = receiveSnapshot(initialThreadListState(), groupOf(makeThread('a'), makeThread('b')));

	state = changeStarted(state, 'r1', { kind: 'remove', target: thread });

	assert.deepEqual(visibleRowIds(state), ['b']);
});

test('a failed removal makes the row visible again', () => {
	let state = receiveSnapshot(initialThreadListState(), groupOf(makeThread('a'), makeThread('b')));
	state = changeStarted(state, 'r1', { kind: 'remove', target: thread });

	state = changeFailed(state, 'r1');

	assert.deepEqual(visibleRowIds(state), ['a', 'b']);
});

test('a confirmed removal stays hidden until a snapshot requested after the confirmation arrives', () => {
	let state = receiveSnapshot(initialThreadListState(), groupOf(makeThread('a'), makeThread('b')));
	state = changeStarted(state, 'r1', { kind: 'remove', target: thread });
	state = changeConfirmed(state, 'r1');
	assert.deepEqual(visibleRowIds(state), ['b']);

	// The server still lists the thread (e.g. it came back), and this snapshot is authoritative.
	state = receiveSnapshot(state, groupOf(makeThread('a'), makeThread('b')));

	assert.deepEqual(visibleRowIds(state), ['a', 'b']);
});

test('an older snapshot does not replace a newer one', () => {
	const [first, olderRequestedAt] = snapshotRequested(initialThreadListState());
	const [second, newerRequestedAt] = snapshotRequested(first);
	let state = snapshotReceived(second, groupOf(makeThread('new')), newerRequestedAt);

	state = snapshotReceived(state, groupOf(makeThread('old')), olderRequestedAt);

	assert.deepEqual(visibleRowIds(state), ['new']);
});

test('removing one of several bundled threads shrinks the bundle', () => {
	const bundle = makeBundle('bundle-1', [makeThread('a', 10), makeThread('b', 20), makeThread('c', 30)]);
	let state = receiveSnapshot(initialThreadListState(), groupOf(bundle));

	state = changeStarted(state, 'r1', { kind: 'remove', target: { kind: 'thread', threadId: 'b' } });

	const [row] = visibleGroups(state)[0].items;
	assert.equal(row.type, 'bundle');
	assert.deepEqual(row.threadIds, ['a', 'c']);
	assert.equal(row.threadCount, 2);
	assert.deepEqual(row.memberThreads.map((member) => member.threadId), ['a', 'c']);
});

test('removing a bundled thread down to one remaining thread unbundles it', () => {
	const bundle = makeBundle('bundle-1', [makeThread('a', 10), makeThread('b', 20)]);
	let state = receiveSnapshot(initialThreadListState(), groupOf(bundle));

	state = changeStarted(state, 'r1', { kind: 'remove', target: { kind: 'thread', threadId: 'b' } });

	const [row] = visibleGroups(state)[0].items;
	assert.equal(row.type, 'thread');
	assert.equal(row.threadId, 'a');
});

test('removing a bundle hides the bundle row', () => {
	const bundle = makeBundle('bundle-1', [makeThread('a'), makeThread('b')]);
	let state = receiveSnapshot(initialThreadListState(), groupOf(bundle, makeThread('c')));

	state = changeStarted(state, 'r1', { kind: 'remove', target: { kind: 'bundle', bundleId: 'bundle-1' } });

	assert.deepEqual(visibleRowIds(state), ['c']);
});

test('groups left empty by a removal are dropped', () => {
	let state = receiveSnapshot(initialThreadListState(), groupOf(makeThread('a')));

	state = changeStarted(state, 'r1', { kind: 'remove', target: thread });

	assert.deepEqual(visibleGroups(state), []);
});

test('there is nothing to show before the first snapshot arrives', () => {
	assert.deepEqual(visibleGroups(initialThreadListState()), []);
});

test('removing a thread that appears in several groups hides it from all of them', () => {
	const [requested, requestedAt] = snapshotRequested(initialThreadListState());
	const withSnapshot = snapshotReceived(requested, [
		{ label: 'Work', items: [makeThread('a'), makeThread('b')] },
		{ label: 'Bills', items: [makeThread('a'), makeThread('c')] },
	], requestedAt);
	const state = changeStarted(withSnapshot, 'removal-1', { kind: 'remove', target: { kind: 'thread', threadId: 'a' } });
	assert.deepEqual(
		visibleGroups(state).map((group) => [group.label, group.items.map((item) => item.threadId)]),
		[['Work', ['b']], ['Bills', ['c']]],
	);
});

function rowFor(state, threadId) {
	return visibleGroups(state).flatMap((group) => group.items).find((item) => item.type !== 'bundle' && item.threadId === threadId);
}

function starred(state, threadId) {
	return rowFor(state, threadId).starred;
}

function starPending(state, threadId) {
	return pendingStarThreadIds(state).has(threadId);
}

test('an optimistic star shows while the request is in flight and is marked pending', () => {
	let state = receiveSnapshot(initialThreadListState(), groupOf(makeThread('a'), makeThread('b')));
	state = changeStarted(state, 's1', { kind: 'set-starred', threadId: 'a', starred: true });

	assert.equal(starred(state, 'a'), true);
	assert.equal(starPending(state, 'a'), true);
	assert.equal(starred(state, 'b'), false);
	assert.equal(starPending(state, 'b'), false);
});

test('a failed star change reverts to the snapshot and is no longer pending', () => {
	let state = receiveSnapshot(initialThreadListState(), groupOf(makeThread('a', 1, true)));
	state = changeStarted(state, 's1', { kind: 'set-starred', threadId: 'a', starred: false });
	assert.equal(starred(state, 'a'), false);

	state = changeFailed(state, 's1');

	assert.equal(starred(state, 'a'), true);
	assert.equal(starPending(state, 'a'), false);
});

test('a confirmed star change is no longer pending and survives stale snapshots', () => {
	let state = receiveSnapshot(initialThreadListState(), groupOf(makeThread('a')));
	state = changeStarted(state, 's1', { kind: 'set-starred', threadId: 'a', starred: true });
	const [requested, requestedAt] = snapshotRequested(state);
	state = changeConfirmed(requested, 's1');

	assert.equal(starPending(state, 'a'), false);
	state = snapshotReceived(state, groupOf(makeThread('a')), requestedAt);

	assert.equal(starred(state, 'a'), true);
	assert.equal(starPending(state, 'a'), false);
});

test('a snapshot requested after confirmation wins over the star change', () => {
	let state = receiveSnapshot(initialThreadListState(), groupOf(makeThread('a')));
	state = changeStarted(state, 's1', { kind: 'set-starred', threadId: 'a', starred: true });
	state = changeConfirmed(state, 's1');

	state = receiveSnapshot(state, groupOf(makeThread('a', 1, false)));

	assert.equal(starred(state, 'a'), false);
});

test('a later star change on the same thread wins over an earlier one', () => {
	let state = receiveSnapshot(initialThreadListState(), groupOf(makeThread('a')));
	state = changeStarted(state, 's1', { kind: 'set-starred', threadId: 'a', starred: true });
	state = changeConfirmed(state, 's1');
	state = changeStarted(state, 's2', { kind: 'set-starred', threadId: 'a', starred: false });

	assert.equal(starred(state, 'a'), false);
});

test('a star change on a bundle member updates the bundle star', () => {
	const bundle = makeBundle('g', [makeThread('a'), makeThread('b', 1, true)]);
	let state = receiveSnapshot(initialThreadListState(), groupOf(bundle));

	state = changeStarted(state, 's1', { kind: 'set-starred', threadId: 'b', starred: false });
	let shown = visibleGroups(state)[0].items[0];
	assert.equal(shown.starred, false);
	assert.deepEqual(shown.memberThreads.map((t) => t.starred), [false, false]);

	state = changeFailed(state, 's1');
	state = changeStarted(state, 's2', { kind: 'set-starred', threadId: 'a', starred: true });
	shown = visibleGroups(state)[0].items[0];
	assert.equal(shown.starred, true);
	assert.deepEqual(shown.memberThreads.map((t) => t.starred), [true, true]);
});

test('star changes and removals apply together', () => {
	let state = receiveSnapshot(initialThreadListState(), groupOf(makeThread('a'), makeThread('b')));
	state = changeStarted(state, 'r1', { kind: 'remove', target: { kind: 'thread', threadId: 'a' } });
	state = changeStarted(state, 's1', { kind: 'set-starred', threadId: 'b', starred: true });

	assert.deepEqual(visibleRowIds(state), ['b']);
	assert.equal(starred(state, 'b'), true);
});

test('a bundle is no longer starred once its only starred member is removed', () => {
	const bundle = makeBundle('g', [makeThread('a'), makeThread('b', 1, true), makeThread('c')]);
	let state = receiveSnapshot(initialThreadListState(), groupOf(bundle));
	state = changeStarted(state, 'r1', { kind: 'remove', target: { kind: 'thread', threadId: 'b' } });

	assert.equal(visibleGroups(state)[0].items[0].starred, false);
});
