import test from 'node:test';
import assert from 'node:assert/strict';

import { createThreadListStore } from '../src/frontend/thread_list_store.js';
import { DAY, HOUR, mailbox, NOW, rowIds, thread } from './support/mailbox_fixtures.js';

function createStore(facts) {
	const clock = { now: NOW };
	const renders = [];
	const store = createThreadListStore({
		now: () => clock.now,
		render: (view, pendingStarThreadIds, animateRemovals) => renders.push({ view, pendingStarThreadIds, animateRemovals }),
	});
	store.snapshotReceived(facts, store.snapshotRequested());
	return { store, clock, shown: () => rowIds(renders.at(-1).view.groups), lastRender: () => renders.at(-1) };
}

const AB = mailbox([thread('a', { lastUpdated: NOW - 1 }), thread('b', { lastUpdated: NOW - 2 })]);
const ARCHIVE_A = [{ type: 'leave-inbox', threadIds: ['a'], to: { kind: 'archive' } }];

test('run shows the action before the request ends, and keeps it when the request succeeds', async () => {
	const { store, shown } = createStore(AB);
	const shownDuringRequest = [];

	const result = await store.run(ARCHIVE_A, async () => {
		shownDuringRequest.push(...shown());
		return { ok: true, value: 1 };
	});

	assert.deepEqual(result, { ok: true, value: 1 });
	assert.deepEqual(shownDuringRequest, ['b']);
	assert.deepEqual(shown(), ['b']);
});

test('run undoes the action when the request fails', async () => {
	const { store, shown } = createStore(AB);
	const failure = { ok: false, error: new Error('no') };

	const result = await store.run(ARCHIVE_A, async () => failure);

	assert.equal(result, failure);
	assert.deepEqual(shown(), ['a', 'b']);
});

test('run undoes the action and rethrows when the request rejects', async (t) => {
	t.mock.method(console, 'error', () => {});
	const { store, shown } = createStore(AB);

	await assert.rejects(store.run(ARCHIVE_A, async () => { throw new Error('offline'); }), /offline/);

	assert.deepEqual(shown(), ['a', 'b']);
});

test('tick shows snoozed threads once their time passes, and asks for a new mailbox until one of the new hour arrives', () => {
	const hideUntils = { a: { type: 'timestamp', value: NOW + 60_000, hiddenOn: NOW } };
	const { store, clock, shown } = createStore({ ...AB, hideUntils });
	assert.deepEqual(shown(), ['b']);

	clock.now = NOW + 120_000;
	assert.equal(store.tick(), false);
	assert.deepEqual(shown().toSorted(), ['a', 'b']);

	clock.now = NOW + HOUR;
	assert.equal(store.tick(), true);
	// The request it led to failed, so it still needs one.
	store.snapshotRequested();
	assert.equal(store.tick(), true);

	store.snapshotReceived(AB, store.snapshotRequested());
	assert.equal(store.tick(), false);
});

test('a mailbox asked for before the hour ended does not count as the new hour\'s', () => {
	const { store, clock } = createStore(AB);
	const requestedAt = store.snapshotRequested();
	clock.now = NOW + HOUR;

	store.snapshotReceived(AB, requestedAt);

	assert.equal(store.tick(), true);
});

test('a new hour\'s mailbox does not animate the threads it leaves out as removed', () => {
	const { store, clock, lastRender } = createStore(AB);
	clock.now = NOW + HOUR;

	store.snapshotReceived(mailbox([thread('b')]), store.snapshotRequested());

	assert.equal(lastRender().animateRemovals, false);
	assert.deepEqual(rowIds(lastRender().view.groups), ['b']);
});

test('within an hour, a thread missing from a new mailbox is animated as removed', () => {
	const { store, lastRender } = createStore(AB);

	store.snapshotReceived(mailbox([thread('b')]), store.snapshotRequested());

	assert.equal(lastRender().animateRemovals, true);
	assert.equal(lastRender().view.listedThreadIds.has('a'), false);
});

test('settling a batch keeps the successes, undoes the failures and leaves the rest pending', () => {
	const { store, shown } = createStore(mailbox(['a', 'b', 'c'].map((id, index) => thread(id, { lastUpdated: NOW - index }))));
	const settle = store.begin(['a', 'b', 'c'].map((id) => ({ type: 'leave-inbox', threadIds: [id], to: { kind: 'archive' } })));
	assert.deepEqual(shown(), []);

	settle((index) => [true, false, undefined][index]);
	assert.deepEqual(shown(), ['b']);

	// "c" is still pending, so can still be undone.
	settle((index) => (index === 2 ? false : undefined));
	assert.deepEqual(shown(), ['b', 'c']);
});

test('a star is reported as pending until its request ends', async () => {
	const { store, lastRender } = createStore(AB);
	const pendingDuringRequest = [];

	await store.run([{ type: 'set-starred', threadId: 'a', starred: true }], async () => {
		pendingDuringRequest.push(...lastRender().pendingStarThreadIds);
		return { ok: true, value: null };
	});

	assert.deepEqual(pendingDuringRequest, ['a']);
	assert.deepEqual([...lastRender().pendingStarThreadIds], []);
});

const LATER = { type: 'when-i-have-time', hiddenOn: NOW };
const MANY = 'abcdefghijklmnopqrst'.split('');
const WHEN_I_HAVE_TIME = mailbox(
	MANY.map((id) => thread(id, { lastUpdated: NOW - DAY, lastReceived: NOW - DAY })),
	{ hideUntils: Object.fromEntries(MANY.map((id) => [id, LATER])) },
);

test('the shuffle stays that of the mailbox shown until one of a new hour arrives', () => {
	const { store, clock, shown, lastRender } = createStore(WHEN_I_HAVE_TIME);
	const first = shown();

	clock.now = NOW + HOUR;
	store.tick();
	assert.deepEqual(shown(), first);

	store.snapshotReceived(WHEN_I_HAVE_TIME, store.snapshotRequested());

	assert.notDeepEqual(shown(), first);
	assert.equal(lastRender().animateRemovals, false);
});

test('a mailbox of the same hour animates what it no longer lists', () => {
	const { store, lastRender } = createStore(AB);

	store.snapshotReceived(mailbox([thread('a')]), store.snapshotRequested());

	assert.equal(lastRender().animateRemovals, true);
});

test('a restored mailbox shows in the shuffle of when it was saved', () => {
	const then = createStore(WHEN_I_HAVE_TIME).shown();
	const renders = [];
	const store = createThreadListStore({ now: () => NOW + 5 * HOUR, render: (view) => renders.push(view) });

	store.snapshotRestored(WHEN_I_HAVE_TIME, NOW);

	assert.deepEqual(rowIds(renders.at(-1).groups), then);
	assert.equal(store.tick(), true);
});

test('actions on a restored mailbox survive the arrival of a mailbox asked for before they finished', async () => {
	const renders = [];
	const store = createThreadListStore({ now: () => NOW, render: (view) => renders.push(view) });
	store.snapshotRestored(AB, NOW - DAY);
	const request = store.snapshotRequested();
	await store.run(ARCHIVE_A, async () => ({ ok: true, value: null }));

	store.snapshotReceived(AB, request);

	assert.deepEqual(rowIds(renders.at(-1).groups), ['b']);
});

test('a restored mailbox does not replace a fetched one', () => {
	const { store, shown } = createStore(AB);

	store.snapshotRestored(mailbox([thread('c')]), NOW - DAY);

	assert.deepEqual(shown(), ['a', 'b']);
});

test('the threads saved for reading offline reach further down than those shown', () => {
	const { store, shown } = createStore(WHEN_I_HAVE_TIME);

	assert.equal(shown().length, 10);
	assert.deepEqual(store.savedThreadIds().slice(0, 10), shown());
	assert.equal(store.savedThreadIds().length, 20);
});
