/** The thread store with threads saved on the device. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { OfflineError } from '../src/frontend/connection.js';
import { createSavedMail } from '../src/frontend/saved_mail.js';
import { messageIdsKey, sizeOf } from '../src/frontend/thread_data_state.js';
import { memoryStorage } from './support/memory_storage.js';
import { downloadHarness, failed, ok, sized, threadData } from './support/thread_data_fixtures.js';
import { quiet, settle } from './support/async.js';

function savedMail(storage = memoryStorage()) {
	return createSavedMail({ storage, setTimer: () => () => {}, persist: async () => true });
}

/** A device that already holds these threads, saved in the order given. */
async function deviceWith(entries) {
	const storage = memoryStorage();
	const { threads } = savedMail(storage);
	Object.entries(entries).forEach(([threadId, data], index) => {
		threads.save(threadId, { key: messageIdsKey(data.messages.map((one) => one.messageId)), size: sizeOf(data), savedAt: index }, data);
	});
	await settle();
	return storage;
}

/** A page load: the store against what is on the device. */
async function launch(threads, { storage = memoryStorage(), ...options } = {}) {
	const saved = savedMail(storage).threads;
	const harness = downloadHarness(threads, { saved, ...options });
	const savedIds = async () => { await settle(); return [...(await saved.index()).keys()].sort(); };
	return { ...harness, saved, storage, savedIds };
}

test('every download is saved on the device', async () => {
	const { render, answer, saved, savedIds } = await launch({ a: ['a1'] });
	await render(['a']);

	await answer('a', ok(threadData(['a1'])));

	assert.deepEqual(await savedIds(), ['a']);
	assert.deepEqual(await saved.read('a'), threadData(['a1']));
});

test('a shown thread saved as the mailbox has it is read from the device, not downloaded', async () => {
	const storage = await deviceWith({ a: threadData(['a1']), b: threadData(['b1']) });
	const { store, render, requested } = await launch({ a: ['a1'], b: ['b1', 'b2'] }, { storage });

	await render(['a', 'b']);

	assert.deepEqual(store.held('a'), threadData(['a1']));
	assert.deepEqual(requested(), ['b']);
});

test('saved threads are read while downloading is not yet allowed, but none is downloaded', async () => {
	const storage = await deviceWith({ a: threadData(['a1']) });
	const { store, app, render, requested } = await launch({ a: ['a1'], b: ['b1'] }, { storage });
	app.active = false;

	await render(['a', 'b']);

	assert.deepEqual(store.held('a'), threadData(['a1']));
	assert.deepEqual(requested(), []);
});

test('a saved copy that cannot be read is downloaded instead', async (t) => {
	quiet(t);
	const storage = await deviceWith({ a: threadData(['a1']) });
	storage.stores.get('threads').set('a', 'nonsense');
	const { render, requested } = await launch({ a: ['a1'] }, { storage });

	await render(['a']);

	assert.deepEqual(requested(), ['a']);
});

test('opening a saved thread that is not in memory reads it from the device', async () => {
	const storage = await deviceWith({ a: threadData(['a1']) });
	const { store, requested } = await launch({ a: ['a1'] }, { storage });

	assert.deepEqual(await store.readSaved('a'), threadData(['a1']));

	assert.deepEqual(store.held('a'), threadData(['a1']));
	assert.deepEqual(requested(), []);
});

test('a saved copy lacking a message, or none at all, is not given out', async () => {
	const storage = await deviceWith({ a: threadData(['a1']) });
	const { store } = await launch({ a: ['a1', 'a2'], b: ['b1'] }, { storage });

	assert.equal(await store.readSaved('a'), null);
	assert.equal(await store.readSaved('b'), null);
});

test('after the shown threads, those further down are saved only, at most two at a time', async () => {
	const { store, render, answer, waiting, savedIds } = await launch(
		{ a: ['a1'], b: ['b1'], c: ['c1'], d: ['d1'] }, { further: ['a', 'b', 'c', 'd'] });

	await render(['a']);
	assert.deepEqual(waiting(), ['a']);

	await answer('a', ok(threadData(['a1'])));
	assert.deepEqual(waiting(), ['b', 'c']);
	await answer('b', ok(threadData(['b1'])));
	await answer('c', ok(threadData(['c1'])));
	await answer('d', ok(threadData(['d1'])));

	assert.deepEqual(await savedIds(), ['a', 'b', 'c', 'd']);
	assert.equal(store.held('d'), null);
});

test('threads further down that are already saved are not downloaded', async () => {
	const storage = await deviceWith({ b: threadData(['b1']), c: threadData(['c1']) });
	const { render, requested } = await launch({ b: ['b1'], c: ['c1', 'c2'] }, { storage, further: ['b', 'c'] });

	await render([]);

	assert.deepEqual(requested(), ['c']);
});

test('a download the mailbox disagrees with is not repeated for a thread further down', async () => {
	const { render, answer, requested } = await launch({ a: ['a1'] }, { further: ['a'] });
	await render([]);
	await answer('a', ok(threadData(['a1', 'a2'])));

	await render([]);

	assert.deepEqual(requested(), ['a']);
});

test('nothing further down is downloaded while offline or hidden, or once saving fails', async (t) => {
	quiet(t);
	const hidden = await launch({ a: ['a1'] }, { further: ['a'] });
	hidden.app.active = false;
	await hidden.render([]);
	assert.deepEqual(hidden.requested(), []);

	const full = await launch({ a: ['a1'], b: ['b1'], c: ['c1'], d: ['d1'] }, { further: ['a', 'b', 'c', 'd'] });
	full.storage.fail = new Set(['write']);
	await full.render([]);
	await full.answer('a', ok(threadData(['a1'])));
	await full.answer('b', ok(threadData(['b1'])));
	await full.answer('c', ok(threadData(['c1'])));
	// 'c' was started before the first write was found to fail.
	assert.deepEqual(full.requested(), ['a', 'b', 'c']);
});

test('opening a thread while it is downloading to be saved gets that download, and holds it', async () => {
	const { store, render, answer, requested } = await launch({ a: ['a1'] }, { further: ['a'] });
	await render([]);

	const opened = store.load('a');
	await answer('a', ok(threadData(['a1'])));

	assert.deepEqual(await opened, ok(threadData(['a1'])));
	assert.deepEqual(store.held('a'), threadData(['a1']));
	assert.deepEqual(requested(), ['a']);
});

test('saved threads the mailbox no longer has are removed', async () => {
	const storage = await deviceWith({ a: threadData(['a1']), gone: threadData(['g1']) });
	const { render, savedIds } = await launch({ a: ['a1'] }, { storage });

	await render(['a']);

	assert.deepEqual(await savedIds(), ['a']);
});

test('a forgotten thread loses its saved copy too', async () => {
	const storage = await deviceWith({ a: threadData(['a1']) });
	const { store, app, savedIds } = await launch({ a: ['a1'] }, { storage });
	app.active = false;
	await store.readSaved('a');

	store.forget('a');

	assert.deepEqual(await savedIds(), []);
	assert.equal(await store.readSaved('a'), null);
});

test('discarding keeps what is saved', async () => {
	const storage = await deviceWith({ a: threadData(['a1']) });
	const { store, savedIds } = await launch({ a: ['a1'] }, { storage });
	await store.readSaved('a');

	store.discard();

	assert.equal(store.held('a'), null);
	assert.deepEqual(await savedIds(), ['a']);
	assert.deepEqual(await store.readSaved('a'), threadData(['a1']));
});

test('over the disk limit, unlisted threads make way first, the oldest first', async () => {
	const storage = await deviceWith({ old: sized(['o1'], 40), newer: sized(['n1'], 40) });
	const { render, answer, savedIds } = await launch(
		{ old: ['o1'], newer: ['n1'], a: ['a1'] }, { storage, diskBudget: 100 });
	await render(['a']);

	await answer('a', ok(sized(['a1'], 40)));

	assert.deepEqual(await savedIds(), ['a', 'newer']);
});

test('a thread further down never pushes out a listed one, and downloading stops when full', async () => {
	const { render, answer, requested, savedIds } = await launch(
		{ a: ['a1'], b: ['b1'], c: ['c1'], d: ['d1'], e: ['e1'] }, { diskBudget: 100, further: ['a', 'b', 'c', 'd', 'e'] });
	await render(['a']);
	await answer('a', ok(sized(['a1'], 60)));
	await answer('b', ok(sized(['b1'], 60)));
	await answer('c', ok(sized(['c1'], 60)));
	await render(['a']);

	assert.deepEqual(await savedIds(), ['a']);
	assert.deepEqual(requested(), ['a', 'b', 'c']);
});

test('a shown thread pushes out one further down', async () => {
	const storage = await deviceWith({ b: sized(['b1'], 60) });
	const { render, answer, savedIds } = await launch(
		{ a: ['a1'], b: ['b1'] }, { storage, diskBudget: 100, further: ['a', 'b'] });
	await render(['a']);

	await answer('a', ok(sized(['a1'], 60)));

	assert.deepEqual(await savedIds(), ['a']);
});

test('opening a thread while offline fails at once, saying it is not saved', async () => {
	const { store, app, requested } = await launch({ a: ['a1'] });
	app.offline = true;

	const result = await store.load('a');

	assert.ok(result.error instanceof OfflineError);
	assert.match(result.error.message, /isn't saved on this device/);
	assert.deepEqual(requested(), []);
});

test('a download that fails for being offline is not held against the thread', async (t) => {
	quiet(t);
	const { store, app, render, answer, requested } = await launch({ a: ['a1'] });
	await render(['a']);
	app.offline = true;
	app.active = false;
	await answer('a', failed(undefined));

	app.offline = false;
	app.active = true;
	store.resume();

	assert.deepEqual(requested(), ['a', 'a']);
});

test('a download that receives nothing is reported as stalled', async (t) => {
	quiet(t);
	const { app, render, advance } = await launch({ a: ['a1'] });
	await render(['a']);

	await advance(30_000);

	assert.equal(app.stalls, 1);
});

test('a thread that leaves the mailbox and returns is saved again without a new download', async () => {
	const { render, answer, setThreads, requested, savedIds } = await launch({ a: ['a1'] });
	await render(['a']);
	await answer('a', ok(threadData(['a1'])));
	setThreads({});
	await render([]);
	assert.deepEqual(await savedIds(), []);

	setThreads({ a: ['a1'] });
	await render(['a']);

	assert.deepEqual(await savedIds(), ['a']);
	assert.deepEqual(requested(), ['a']);
});

test('a returning thread that no longer fits on the device is left out, and not fetched again', async () => {
	const { render, answer, setThreads, requested, savedIds } = await launch({ a: ['a1'], b: ['b1'] }, { diskBudget: 100 });
	await render(['a']);
	await answer('a', ok(sized(['a1'], 60)));
	setThreads({ b: ['b1'] });
	await render(['b']);
	await answer('b', ok(sized(['b1'], 60)));

	setThreads({ a: ['a1'], b: ['b1'] });
	await render(['b', 'a']);
	await render(['b', 'a']);

	assert.deepEqual(await savedIds(), ['b']);
	assert.deepEqual(requested(), ['a', 'b']);
});

test('a thread that failed to be saved is saved later, without being downloaded again', async (t) => {
	quiet(t);
	const { render, answer, advance, storage, requested, savedIds } = await launch({ a: ['a1'] });
	storage.fail = new Set(['write']);
	await render(['a']);
	await answer('a', ok(threadData(['a1'])));
	storage.fail = new Set();
	await render(['a']);
	assert.deepEqual(await savedIds(), []);

	await advance(60_000);

	assert.deepEqual(await savedIds(), ['a']);
	assert.deepEqual(requested(), ['a']);
});

test('a failed overwrite leaves no older copy, and does not count as saved', async (t) => {
	quiet(t);
	const storage = await deviceWith({ a: threadData(['a1']) });
	const { store, setThreads, render, answer, savedIds } = await launch({ a: ['a1'] }, { storage });
	await render(['a']);
	setThreads({ a: ['a1', 'a2'] });
	const put = storage.write;
	// Puts fail, as on a full device, while deletes still work.
	storage.write = async (writes) => {
		if (writes.some((write) => write.kind === 'put')) {
			throw new Error('full');
		}
		return put(writes);
	};

	await render(['a']);
	await answer('a', ok(threadData(['a1', 'a2'])));

	assert.deepEqual(await savedIds(), []);
	store.discard();
	assert.equal(await store.readSaved('a'), null);
});

test('downloads for the device resume once it takes writes again, less and less often meanwhile', async (t) => {
	quiet(t);
	const further = ['a', 'b', 'c', 'd', 'e', 'f'];
	const { render, answer, advance, waiting, storage, savedIds } = await launch(
		Object.fromEntries(further.map((id) => [id, [id + '1']])), { further });
	storage.fail = new Set(['write']);
	await render([]);
	await answer('a', ok(threadData(['a1'])));
	await answer('b', ok(threadData(['b1'])));
	// Started before the first write was found to fail.
	await answer('c', ok(threadData(['c1'])));
	assert.deepEqual(waiting(), []);

	await advance(30_000);
	assert.equal(waiting().length, 1);
	await answer(waiting()[0], ok(threadData([waiting()[0] + '1'])));
	await advance(30_000);
	assert.deepEqual(waiting(), []);

	storage.fail = new Set();
	await advance(30_000);
	while (waiting().length > 0) {
		await answer(waiting()[0], ok(threadData([waiting()[0] + '1'])));
	}
	await advance(60 * 60_000);
	while (waiting().length > 0) {
		await answer(waiting()[0], ok(threadData([waiting()[0] + '1'])));
	}

	assert.deepEqual(await savedIds(), further);
});

test('a read overtaken by a new save of the thread does not hold up the downloads after it', async () => {
	const storage = await deviceWith({ a: threadData(['a1']) });
	const real = savedMail(storage).threads;
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	const saved = { ...real, hasStorage: true, read: async (threadId) => { await gate; return real.read(threadId); } };
	const { store, render, answer, requested } = downloadHarness({ a: ['a1'], b: ['b1'] }, { saved, further: ['a', 'b'] });
	await render(['a']);

	const opened = store.load('a');
	await answer('a', ok(threadData(['a1'])));
	await opened;
	release();
	await settle();

	assert.deepEqual(requested(), ['a', 'b']);
});

for (const [name, open, expected] of [
	['is checked once downloading is allowed, and only once', () => {}, ['a']],
	['is not checked if closed meanwhile', (store) => store.unwatch(), []],
]) {
	test(`a thread to be refreshed while downloading was not allowed ${name}`, async () => {
		const storage = await deviceWith({ a: threadData(['a1']) });
		const { store, app, render, answer, requested } = await launch({ a: ['a1'] }, { storage });
		app.active = false;
		await render(['a']);
		store.watch('a', ['a1'], () => {});
		store.refresh('a');
		open(store);

		app.active = true;
		store.resume();
		await settle();
		if (expected.length > 0) {
			await answer('a', ok(threadData(['a1'])));
		}
		store.resume();
		await render(['a']);

		assert.deepEqual(requested(), expected);
	});
}
