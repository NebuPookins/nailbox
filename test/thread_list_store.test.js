import test from 'node:test';
import assert from 'node:assert/strict';

import { createThreadListStore } from '../src/frontend/thread_list_store.js';
import { HOUR, mailbox, NOW, rowIds, thread } from './support/mailbox_fixtures.js';

function createStore(facts) {
	const clock = { now: NOW };
	const renders = [];
	const store = createThreadListStore({
		now: () => clock.now,
		render: (view, pendingStarThreadIds) => renders.push({ view, pendingStarThreadIds }),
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

test('tick shows snoozed threads once their time passes, and reports a new clock hour once', () => {
	const hideUntils = { a: { type: 'timestamp', value: NOW + 60_000, hiddenOn: NOW } };
	const { store, clock, shown } = createStore({ ...AB, hideUntils });
	assert.deepEqual(shown(), ['b']);

	clock.now = NOW + 120_000;
	assert.equal(store.tick(), false);
	assert.deepEqual(shown().toSorted(), ['a', 'b']);

	clock.now = NOW + HOUR;
	assert.equal(store.tick(), true);
	assert.equal(store.tick(), false);
});

test('a new hour\'s mailbox does not make the threads it leaves out look removed', () => {
	const { store, clock, lastRender } = createStore(AB);
	clock.now = NOW + HOUR;

	store.snapshotReceived(mailbox([thread('b')]), store.snapshotRequested());

	assert.ok(lastRender().view.listedThreadIds.has('a'));
	assert.deepEqual(rowIds(lastRender().view.groups), ['b']);
});

test('within an hour, a thread missing from a new mailbox is no longer listed', () => {
	const { store, lastRender } = createStore(AB);

	store.snapshotReceived(mailbox([thread('b')]), store.snapshotRequested());

	assert.equal(lastRender().view.listedThreadIds.has('a'), false);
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
