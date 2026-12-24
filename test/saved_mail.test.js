import test from 'node:test';
import assert from 'node:assert/strict';

import { createSavedMail, createStoredEraseMarker } from '../src/frontend/saved_mail.js';
import { memoryStorage } from './support/memory_storage.js';
import { threadData } from './support/thread_data_fixtures.js';
import { mailbox, NOW, thread } from './support/mailbox_fixtures.js';
import { quiet, settle } from './support/async.js';

function harness(storage = memoryStorage()) {
	const app = { timers: [], persisted: 0 };
	const saved = createSavedMail({
		storage,
		setTimer: (callback) => {
			app.timers = [...app.timers, callback];
			return () => { app.timers = app.timers.filter((other) => other !== callback); };
		},
		persist: async () => { app.persisted += 1; return true; },
	});
	return {
		saved,
		storage,
		app,
		/** Lets the delayed writes happen. */
		async elapse() {
			app.timers.splice(0).forEach((callback) => callback());
			await settle();
		},
	};
}

const record = (savedAt, threadId = 'a') => ({ emailAddress: 'me@example.com', savedAt, mailbox: mailbox([thread(threadId)]) });
const INFO = { key: 'a1', size: 10, savedAt: NOW };

test('what is saved can be read back', async (t) => {
	quiet(t);
	const { saved, elapse } = harness();

	saved.saveMailbox(record(NOW));
	saved.saveSetting('labels', [{ id: 'Label_1', name: 'Work' }]);
	saved.saveSetting('renderModes', { 'a@example.com': 'plain' });
	saved.saveSetting('trustedImageSenders', ['a@example.com']);
	saved.threads.save('a', INFO, threadData(['a1']));
	await elapse();

	assert.deepEqual(await saved.readMailbox(), record(NOW));
	assert.deepEqual(await saved.readSetting('labels'), [{ id: 'Label_1', name: 'Work' }]);
	assert.deepEqual(await saved.readSetting('renderModes'), { 'a@example.com': 'plain' });
	assert.deepEqual(await saved.readSetting('trustedImageSenders'), ['a@example.com']);
	assert.deepEqual(await saved.threads.index(), new Map([['a', INFO]]));
	assert.deepEqual(await saved.threads.read('a'), threadData(['a1']));
});

test('of mailboxes saved close together, only the newest is kept', async (t) => {
	quiet(t);
	const { saved, elapse } = harness();

	saved.saveMailbox(record(NOW, 'a'));
	saved.saveMailbox(record(NOW + 2, 'b'));
	saved.saveMailbox(record(NOW + 1, 'c'));
	await elapse();

	assert.deepEqual(await saved.readMailbox(), record(NOW + 2, 'b'));
});

test('an older mailbox, e.g. from another tab, does not overwrite a newer one', async (t) => {
	quiet(t);
	const storage = memoryStorage();
	const first = harness(storage);
	const second = harness(storage);
	first.saved.saveMailbox(record(NOW + 1, 'new'));
	await first.elapse();

	second.saved.saveMailbox(record(NOW, 'old'));
	await second.elapse();

	assert.deepEqual(await second.saved.readMailbox(), record(NOW + 1, 'new'));
});

test('a record that does not fit is dropped as if never saved', async (t) => {
	quiet(t);
	const { saved, storage } = harness();
	storage.stores.get('mailbox').set('current', { emailAddress: 'me@example.com', savedAt: NOW, mailbox: { threads: 'none' } });
	storage.stores.get('settings').set('labels', 'nonsense');
	storage.stores.get('threadIndex').set('a', { key: 1 });
	storage.stores.get('threadIndex').set('b', INFO);
	storage.stores.get('threads').set('b', { messages: 'none' });

	assert.equal(await saved.readMailbox(), null);
	assert.equal(await saved.readSetting('labels'), null);
	assert.deepEqual([...(await saved.threads.index()).keys()], ['b']);
	assert.equal(await saved.threads.read('b'), null);
	assert.deepEqual([...storage.stores.values()].map((records) => records.size), [0, 0, 0, 0, 0]);
});

test('erasing also beats what was asked to be saved before it', async (t) => {
	quiet(t);
	const { saved, storage, elapse } = harness();
	let open;
	storage.gate = new Promise((resolve) => { open = resolve; });
	saved.threads.save('a', INFO, threadData(['a1']));
	saved.threads.save('b', INFO, threadData(['b1']));
	saved.saveMailbox(record(NOW));
	await settle();

	const erased = saved.erase();
	open();
	await erased;
	await elapse();

	assert.equal(await saved.readMailbox(), null);
	assert.deepEqual(await saved.threads.index(), new Map());
	assert.equal(await saved.threads.read('a'), null);
});

test('a read that was under way when everything was erased finds nothing', async (t) => {
	quiet(t);
	const { saved, elapse } = harness();
	saved.saveMailbox(record(NOW));
	await elapse();

	const read = saved.readMailbox();
	const erased = saved.erase();

	assert.equal(await read, null);
	await erased;
});

test('a slow read does not hold up another read', async (t) => {
	quiet(t);
	const storage = memoryStorage();
	let finish;
	const slow = new Promise((resolve) => { finish = resolve; });
	const { saved, elapse } = harness({
		...storage,
		get: async (store, key) => {
			if (key === 'a') {
				await slow;
			}
			return storage.get(store, key);
		},
	});
	saved.threads.save('a', INFO, threadData(['a1']));
	saved.threads.save('b', INFO, threadData(['b1']));
	await elapse();

	const first = saved.threads.read('a');

	assert.deepEqual(await saved.threads.read('b'), threadData(['b1']));
	finish();
	assert.deepEqual(await first, threadData(['a1']));
});

test('saving works again after erasing', async (t) => {
	quiet(t);
	const { saved, elapse } = harness();
	await saved.erase();

	saved.saveMailbox(record(NOW));
	await elapse();

	assert.deepEqual(await saved.readMailbox(), record(NOW));
});

test('storage that fails is logged, and reading then finds nothing', async (t) => {
	const [, , error] = quiet(t);
	const { saved, storage, elapse } = harness();
	storage.fail = new Set(['get', 'entries', 'write', 'update', 'clear']);

	saved.saveMailbox(record(NOW));
	const written = saved.threads.save('a', INFO, threadData(['a1']));
	await elapse();

	assert.equal(await written, false);
	assert.equal(await saved.readMailbox(), null);
	assert.deepEqual(await saved.threads.index(), new Map());
	assert.equal(await saved.threads.read('a'), null);
	assert.equal(await saved.erase(), false);
	assert.ok(error.mock.callCount() > 0);
});

test('without storage nothing is saved and nothing fails', async () => {
	const { saved, elapse } = harness(null);

	saved.saveMailbox(record(NOW));
	await elapse();

	assert.equal(await saved.readMailbox(), null);
	assert.equal(saved.threads.hasStorage, false);
	assert.equal(await saved.erase(), true);
	assert.equal(await saved.claim('me@example.com'), true);
});

test('the browser is asked once to keep what is saved, after the first save that works', async (t) => {
	quiet(t);
	const { saved, storage, app, elapse } = harness();
	storage.fail = new Set(['write']);
	saved.saveSetting('labels', []);
	await settle();
	assert.equal(app.persisted, 0);

	storage.fail = new Set();
	saved.saveSetting('labels', []);
	saved.saveMailbox(record(NOW));
	await elapse();

	assert.equal(app.persisted, 1);
});

/** A page load on the device, sharing what outlives a page. */
function page(storage, eraseMarker) {
	return createSavedMail({ storage, eraseMarker, setTimer: () => () => {}, persist: async () => true });
}

function marker() {
	let scope = null;
	return { pending: () => scope, setPending: (next) => { scope = next; } };
}

test('erasing reports whether it worked', async (t) => {
	quiet(t);
	const storage = memoryStorage();
	const saved = page(storage, marker());

	assert.equal(await saved.erase(), true);
	storage.fail = new Set(['clear']);
	assert.equal(await saved.erase(), false);
});

test('mail that failed to be erased is not shown again, and is erased at a later launch', async (t) => {
	quiet(t);
	const storage = memoryStorage();
	const eraseMarker = marker();
	const first = page(storage, eraseMarker);
	first.saveSetting('labels', []);
	await first.threads.save('a', INFO, threadData(['a1']));
	storage.fail = new Set(['clear']);
	await first.erase();

	const second = page(storage, eraseMarker);
	assert.equal(await second.readSetting('labels'), null);
	assert.equal(await second.threads.read('a'), null);
	assert.deepEqual(await second.threads.index(), new Map());

	storage.fail = new Set();
	const third = page(storage, eraseMarker);
	await third.threads.index();
	assert.equal(await third.readSetting('labels'), null);
	assert.equal(storage.stores.get('threads').size, 0);
});

test('claiming erases what another account saved, but not what is saved afterwards', async (t) => {
	quiet(t);
	const storage = memoryStorage();
	const first = page(storage, marker());
	await first.claim('old@example.com');
	await first.threads.save('old', INFO, threadData(['a1']));

	const second = page(storage, marker());
	const claimed = second.claim('new@example.com');
	const written = second.threads.save('new', INFO, threadData(['b1']));

	assert.equal(await claimed, true);
	assert.equal(await written, true);
	assert.deepEqual([...(await second.threads.index()).keys()], ['new']);
});

test('claiming keeps what the same account saved', async (t) => {
	quiet(t);
	const storage = memoryStorage();
	const first = page(storage, marker());
	await first.claim('me@example.com');
	await first.threads.save('a', INFO, threadData(['a1']));

	const second = page(storage, marker());
	await second.claim('me@example.com');

	assert.deepEqual([...(await second.threads.index()).keys()], ['a']);
});

test('the owner of a saved mailbox counts, and an unerasable one is reported and not shown', async (t) => {
	quiet(t);
	const { saved, storage, elapse } = harness();
	saved.saveMailbox(record(NOW));
	await elapse();
	storage.fail = new Set(['clear']);

	assert.equal(await saved.claim('new@example.com'), false);
	assert.equal(await saved.readMailbox(), null);
});

test('saved mail whose owner cannot be read is no longer given out, which is not an account mix-up', async (t) => {
	quiet(t);
	const { saved, storage, elapse } = harness();
	saved.saveMailbox(record(NOW));
	await elapse();
	storage.fail = new Set(['get']);

	assert.equal(await saved.claim('me@example.com'), true);
	storage.fail = new Set();
	assert.equal(await saved.readMailbox(), null);
});

/** localStorage holding these entries. */
function localEntries(entries = {}) {
	const values = new Map(Object.entries(entries));
	return { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: (key) => values.delete(key) };
}

test('mail whose owner cannot be read is erased at the next launch, but the waiting actions are kept', async (t) => {
	quiet(t);
	const storage = memoryStorage();
	const local = localEntries();
	const stored = () => createStoredEraseMarker(() => local, 'erase');
	const first = page(storage, stored());
	first.saveSetting('labels', []);
	await first.queue.put('one', { id: 'one' });
	storage.fail = new Set(['get']);
	await first.claim('me@example.com');
	storage.fail = new Set();

	assert.equal(await first.readSetting('labels'), null);
	assert.deepEqual(await first.queue.read(), [['one', { id: 'one' }]]);
	assert.equal(await first.queue.put('two', { id: 'two' }), true);

	const second = page(storage, stored());
	assert.deepEqual((await second.queue.read()).map(([id]) => id), ['one', 'two']);
	assert.equal(await second.readSetting('labels'), null);
	assert.equal(storage.stores.get('settings').size, 0);
});

test('while everything is still to be erased, a waiting action is not reported as saved', async (t) => {
	quiet(t);
	const storage = memoryStorage();
	const eraseMarker = marker();
	const saved = page(storage, eraseMarker);
	storage.fail = new Set(['clear']);
	const erasing = saved.erase();

	const put = saved.queue.put('one', { id: 'one' });
	const update = saved.queue.update('one', () => ({ id: 'one' }));

	assert.equal(await erasing, false);
	assert.equal(await put, false);
	assert.equal(await update, false);
	assert.equal(await saved.queue.read(), null);
});

test('an erasure owed by an older version covers the waiting actions too', async (t) => {
	quiet(t);
	const storage = memoryStorage();
	await page(storage, marker()).queue.put('one', { id: 'one' });

	const local = localEntries({ erase: 'yes' });
	const saved = page(storage, createStoredEraseMarker(() => local, 'erase'));

	assert.deepEqual(await saved.queue.read(), []);
});
