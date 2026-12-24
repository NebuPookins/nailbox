/** Triage actions saved on the device and sent later. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { operationSchema, requestOf } from '../src/frontend/action_operations.js';
import { NOT_SAVED_MESSAGE } from '../src/frontend/action_queue.js';
import { OfflineError } from '../src/frontend/connection.js';
import { quiet } from './support/async.js';
import { NOW, thread } from './support/mailbox_fixtures.js';
import { memoryStorage } from './support/memory_storage.js';
import { FACTS, flush, ME, ok, queueHarness, refused, sharedLock, unreachable } from './support/queue_harness.js';

const archive = (app, threadId) => app.actions.archiveThread(threadId, app.seen(threadId));
/** A request that is never answered. */
const never = () => new Promise(() => {});
const gone = () => refused(404, 'Gmail no longer has this thread.', 'GMAIL_NOT_FOUND');
const expired = () => refused(401, 'Google authorization expired or was revoked.', 'GOOGLE_REAUTH_REQUIRED');

/** A later launch on the same device, showing the saved mailbox. */
async function relaunch(storage, options = {}) {
	const app = queueHarness({ storage, restored: { mailbox: FACTS, savedAt: NOW - 1 }, ...options });
	await app.queue.load();
	await flush();
	return app;
}

test('an action taken offline survives a relaunch and is sent once back', async (t) => {
	quiet(t);
	const storage = memoryStorage();
	const first = queueHarness({ storage, offline: true });
	await archive(first, 'a');

	const second = await relaunch(storage, { offline: true });
	assert.equal(second.shown().includes('a'), false);
	assert.deepEqual(second.queue.waiting().map((change) => change.description), ['Archive "Subject a"']);

	second.app.offline = false;
	second.queue.resume();
	await flush();

	assert.deepEqual(second.calls, [['archiveThread', 'a', ['m-a']]]);
	assert.equal(second.queue.waitingCount(), 0);
	assert.equal(second.shown().includes('a'), false);
});

test('actions on one thread go in order, others at the same time, at most four', async (t) => {
	quiet(t);
	const app = queueHarness();
	const answers = [];
	app.app.respond = () => new Promise((resolve) => answers.push(resolve));

	void app.actions.setStarred({ threadId: 'a', starred: true });
	void archive(app, 'a');
	for (const id of ['b', 'c', 'd', 'e']) {
		void archive(app, id);
	}
	await flush();
	assert.deepEqual(app.calls.map(([name, id]) => [name, id]), [['starThread', 'a'], ['archiveThread', 'b'], ['archiveThread', 'c'], ['archiveThread', 'd']]);

	answers[0](ok());
	await flush();
	assert.deepEqual(app.calls.at(-1).slice(0, 2), ['archiveThread', 'a']);
});

test('an action whose answer was lost is sent again', async (t) => {
	quiet(t);
	const app = queueHarness();
	app.app.respond = () => unreachable();
	await archive(app, 'a');
	assert.equal(app.shown().includes('a'), false);
	assert.equal(app.queue.waitingCount(), 1);

	app.app.respond = () => undefined;
	app.queue.resume();
	await flush();

	assert.deepEqual(app.names(), ['archiveThread', 'archiveThread']);
	assert.equal(app.queue.waitingCount(), 0);
});

test('an action under way when the app closed is sent again', async (t) => {
	quiet(t);
	const storage = memoryStorage();
	const first = queueHarness({ storage });
	first.app.respond = never;
	void archive(first, 'a');
	await flush();

	const second = await relaunch(storage);

	assert.deepEqual(second.names(), ['archiveThread']);
	assert.equal(second.queue.waitingCount(), 0);
});

test('what was sent stays applied until a newer mailbox is saved', async (t) => {
	quiet(t);
	const storage = memoryStorage();
	const first = queueHarness({ storage });
	await archive(first, 'a');
	await flush();

	const second = await relaunch(storage, { offline: true });
	assert.equal(second.shown().includes('a'), false);
	assert.equal(second.queue.waitingCount(), 0);

	second.queue.mailboxSaved(NOW + 1);
	await flush();
	assert.deepEqual(second.stored(), []);
});

test('a record the restored mailbox already reflects is not applied over it', async (t) => {
	quiet(t);
	const storage = memoryStorage();
	const first = queueHarness({ storage });
	await archive(first, 'a');
	await flush();

	const second = queueHarness({ storage, restored: { mailbox: FACTS, savedAt: NOW + 1 } });
	second.queue.mailboxSaved(NOW + 1);
	await second.queue.load();
	await flush();

	// The mailbox was asked for after the send, so the thread is back.
	assert.equal(second.shown().includes('a'), true);
	assert.deepEqual(second.stored(), []);
});

test('a reply that arrived meanwhile brings the thread back, saying why', async (t) => {
	quiet(t);
	const app = queueHarness({ offline: true });
	await archive(app, 'a');
	app.app.respond = () => refused(409, 'Not archived: a new message arrived in this thread.', 'UNSEEN_MESSAGES');

	app.app.offline = false;
	app.queue.resume();
	await flush();

	assert.equal(app.shown().includes('a'), true);
	assert.equal(app.queue.waitingCount(), 0);
	assert.deepEqual(app.announcements.filter((one) => one.type === 'error').map((one) => one.message), [
		'Not sent: Archive "Subject a". Not archived: a new message arrived in this thread.',
	]);
});

test('after a permanent failure the actions that depended on it are still tried', async (t) => {
	quiet(t);
	const app = queueHarness({ offline: true });
	await app.actions.setStarred({ threadId: 'a', starred: true });
	await archive(app, 'a');
	app.app.respond = (name) => (name === 'starThread' ? gone() : undefined);

	app.app.offline = false;
	app.queue.resume();
	await flush();

	assert.deepEqual(app.names(), ['starThread', 'archiveThread']);
	assert.equal(app.queue.waitingCount(), 0);
});

test('a 500 without a code is retried, and given up on at the fifth', async (t) => {
	quiet(t);
	const app = queueHarness();
	app.app.respond = () => refused(500, 'Internal Server Error');
	await archive(app, 'a');

	for (let retry = 0; retry < 3; retry++) {
		await app.elapse(10 * 60_000);
	}
	assert.equal(app.queue.waitingCount(), 1);
	await app.elapse(10 * 60_000);
	await app.elapse(10 * 60_000);

	assert.equal(app.calls.length, 5);
	assert.equal(app.queue.waitingCount(), 0);
	assert.equal(app.shown().includes('a'), true);
});

for (const [name, answer] of [
	['a rate limit', () => refused(429, 'Gmail is limiting requests.', 'GMAIL_RATE_LIMITED')],
	['Gmail being unavailable', () => refused(503, "Gmail couldn't be reached.", 'GMAIL_UNAVAILABLE')],
]) {
	test(`${name} keeps the action waiting, to be tried again later`, async (t) => {
		quiet(t);
		const app = queueHarness();
		app.app.respond = answer;
		assert.deepEqual(await archive(app, 'a'), { ok: true });
		assert.equal(app.queue.waiting()[0].lastError, answer().error.message);

		app.app.respond = () => undefined;
		await app.elapse(10 * 60_000);

		assert.equal(app.queue.waitingCount(), 0);
	});
}

test('an expired sign-in holds the actions until the account is confirmed again', async (t) => {
	quiet(t);
	const app = queueHarness();
	app.app.respond = expired;
	await archive(app, 'a');
	assert.ok(app.last().message.endsWith('It will be sent once you sign in to Google again.'), app.last().message);
	assert.deepEqual(app.events.map((event) => event.kind), ['sign-in-needed']);

	app.app.account = { address: ME, status: 'expired' };
	app.queue.accountChanged();
	await archive(app, 'b');
	assert.equal(app.calls.length, 1);
	assert.equal(app.queue.waitingCount(), 2);

	app.app.respond = () => undefined;
	app.app.account = { address: ME, status: 'confirmed' };
	app.queue.accountChanged();
	await flush();

	assert.equal(app.queue.waitingCount(), 0);
	assert.equal(app.calls.length, 3);
});

test('nothing is sent to another account, and what was waiting is dropped with a count', async (t) => {
	quiet(t);
	const storage = memoryStorage();
	const first = queueHarness({ storage, offline: true });
	await archive(first, 'a');

	const second = queueHarness({ storage });
	second.app.account = { address: 'other@example.com', status: 'confirmed' };
	await second.queue.load();
	await flush();

	assert.deepEqual(second.calls, []);
	assert.deepEqual(second.stored(), []);
	assert.equal(second.last().message, 'Another Gmail account is connected, so 1 change waiting to be sent was dropped.');
});

test('nothing is sent before the account is confirmed', async (t) => {
	quiet(t);
	const app = queueHarness();
	app.app.account = { address: ME, status: 'unconfirmed' };

	await archive(app, 'a');

	assert.deepEqual(app.calls, []);
	assert.equal(app.queue.waitingCount(), 1);
});

test('Undo of an action never attempted drops it, and nothing is sent', async (t) => {
	quiet(t);
	const app = queueHarness({ offline: true });
	await archive(app, 'a');
	const button = app.last().action;

	await button.onClick();
	assert.equal(app.last().action, undefined);
	app.app.offline = false;
	app.queue.resume();
	await flush();

	assert.deepEqual(app.calls, []);
	assert.deepEqual(app.stored(), []);
	assert.equal(app.shown().includes('a'), true);
});

test('Undo of a bundle that was never sent also drops what was to be done to it', async (t) => {
	quiet(t);
	const app = queueHarness({ offline: true });
	await app.actions.createBundle(['a', 'b']);
	const [created] = app.queue.waiting();
	const { bundleId } = app.stored()[0].operation;
	await app.actions.ungroupBundle(bundleId);
	await archive(app, 'c');
	const ungroup = app.queue.waiting()[1];
	assert.deepEqual(app.queue.waiting()[0].alsoUndoes, [ungroup.id]);

	const result = app.queue.undo(created.id);

	assert.deepEqual(result.alsoUndone.map((one) => one.id), [ungroup.id]);
	assert.deepEqual(app.queue.waiting().map((one) => one.description), ['Archive "Subject c"']);
	assert.deepEqual(app.shown(), ['a', 'b', 'd', 'e', 'f', 'g']);
});

test('Undo of an action that may have been sent queues its reverse after it, once', async (t) => {
	quiet(t);
	const app = queueHarness();
	app.app.respond = () => unreachable();
	await archive(app, 'a');
	const button = app.last().action;
	app.app.offline = true;

	const undoing = button.onClick();
	await undoing;
	assert.equal(app.shown().includes('a'), true);
	await button.onClick();

	app.app.respond = () => undefined;
	app.app.offline = false;
	app.queue.resume();
	await flush();
	assert.deepEqual(app.names(), ['archiveThread', 'archiveThread', 'unarchiveThread']);
});

test('the Undo button still works once the sent action has left the queue', async (t) => {
	quiet(t);
	const app = queueHarness();
	await app.actions.moveThreadToLabel('a', 'Label_1', app.seen('a'));
	const button = app.last().action;
	app.queue.mailboxSaved(NOW + 1);

	await button.onClick();

	assert.deepEqual(app.calls.at(-1), ['unmoveThread', 'a', { addedLabelIds: ['Label_1'] }]);
});

test('an action with no reverse can be undone only while never attempted', async (t) => {
	quiet(t);
	const app = queueHarness({ offline: true });
	await app.actions.hideThread('a', { type: 'when-i-have-time' }, app.seen('a'));
	assert.deepEqual(app.queue.waiting()[0].alsoUndoes, []);
	app.app.respond = () => unreachable();
	app.app.offline = false;
	app.queue.resume();
	await flush();

	const [hide] = app.queue.waiting();

	assert.equal(hide.alsoUndoes, null);
	assert.deepEqual(app.queue.undo(hide.id), { kind: 'unavailable' });
});

test('a move undone before it was answered takes off what it turns out to have added', async (t) => {
	quiet(t);
	const app = queueHarness();
	let answer;
	app.app.respond = (name) => (name === 'moveThreadToLabel' ? new Promise((resolve) => { answer = resolve; }) : undefined);
	void app.actions.moveThreadToLabel('a', 'Label_1', app.seen('a'));
	await flush();

	app.queue.undo(app.queue.waiting()[0].id);
	answer(ok({ addedLabelIds: [] }));
	await flush();

	assert.deepEqual(app.calls.at(-1), ['unmoveThread', 'a', { addedLabelIds: [] }]);
});

test('threads of a bundle that failed for now stay off the list and are sent again', async (t) => {
	quiet(t);
	const app = queueHarness();
	app.app.respond = () => ok({ threadIds: ['t1'], skippedThreadIds: [], failedThreadIds: ['t2'], retryableThreadIds: ['t2'], alreadyOutThreadIds: [] });
	await app.actions.archiveBundle('g');
	assert.equal(app.last().message, 'Archived 1 thread. 1 will be tried again.');
	assert.equal(app.shown().includes('t2'), false);
	assert.equal(app.queue.waitingCount(), 1);

	app.app.respond = () => undefined;
	await app.elapse(10 * 60_000);

	assert.deepEqual(app.calls.at(-1), ['archiveBundle', 'g', { t2: ['m-t2'] }]);
	assert.equal(app.queue.waitingCount(), 0);
});

test('online, an action is still carried out if it cannot be saved', async (t) => {
	quiet(t);
	const storage = memoryStorage();
	storage.fail = new Set(['write', 'update']);
	const app = queueHarness({ storage });

	assert.deepEqual(await archive(app, 'a'), { ok: true });

	assert.deepEqual(app.names(), ['archiveThread']);
});

for (const [name, options] of [
	['saving fails', () => { const storage = memoryStorage(); storage.fail = new Set(['write']); return { storage }; }],
	['there is no storage', () => ({ hasStorage: false })],
]) {
	test(`offline, when ${name} the action is undone in the list and reported`, async (t) => {
		quiet(t);
		const app = queueHarness({ offline: true, ...options() });

		const result = await archive(app, 'a');

		assert.equal(result.ok, false);
		assert.equal(app.last().message, NOT_SAVED_MESSAGE);
		assert.equal(app.shown().includes('a'), true);
		assert.equal(app.queue.waitingCount(), 0);
	});
}

test('a request refused for being offline counts as never attempted', async (t) => {
	quiet(t);
	const app = queueHarness();
	app.app.respond = () => ({ ok: false, error: new OfflineError('offline') });
	await app.actions.hideThread('a', { type: 'when-i-have-time' }, app.seen('a'));

	assert.deepEqual(app.queue.waiting()[0].alsoUndoes, []);
});

test('two tabs sharing the storage send each action once', async (t) => {
	quiet(t);
	const storage = memoryStorage();
	const lock = sharedLock();
	const first = queueHarness({ storage, lock, offline: true });
	const second = queueHarness({ storage, lock });
	await archive(first, 'a');
	await second.queue.sync();
	await flush();
	assert.equal(second.shown().includes('a'), false);

	first.app.offline = false;
	first.queue.resume();
	second.queue.resume();
	await flush();

	assert.equal(first.calls.length + second.calls.length, 1);
	assert.equal(first.queue.waitingCount(), 0);
});

test('a tab does not send what another has since undone', async (t) => {
	quiet(t);
	const storage = memoryStorage();
	const first = queueHarness({ storage, offline: true });
	await archive(first, 'a');
	const second = queueHarness({ storage, offline: true });
	await second.queue.load();

	first.queue.undo(first.queue.waiting()[0].id);
	await flush();
	second.app.offline = false;
	second.queue.resume();
	await flush();

	assert.deepEqual(second.calls, []);
	assert.equal(second.queue.waitingCount(), 0);
});

test('actions that waited are announced together once sent', async (t) => {
	quiet(t);
	const app = queueHarness({ offline: true });
	for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) {
		await archive(app, id);
	}
	const before = app.announcements.length;

	app.app.offline = false;
	app.queue.resume();
	await flush();

	assert.deepEqual(app.announcements.slice(before).map((one) => one.message), ['Sent 6 changes.', 'Sent 6 changes.']);
	assert.equal(app.announcements.at(-1).type, 'success');
});

const summaries = (app) => app.events.filter((event) => event.kind === 'summary');

/** Takes the archives offline and then comes back. */
async function archiveThenReconnect(app, ...threadIds) {
	app.app.offline = true;
	for (const id of threadIds) {
		await archive(app, id);
	}
	app.app.offline = false;
	app.queue.resume();
	await flush();
}

test('a summary does not mention the failures of an earlier round of sending', async (t) => {
	quiet(t);
	const app = queueHarness();
	app.app.respond = () => gone();
	await archiveThenReconnect(app, 'a');
	assert.deepEqual(summaries(app), []);

	app.app.respond = () => undefined;
	await archiveThenReconnect(app, 'b');

	assert.deepEqual(summaries(app), [{ kind: 'summary', sent: 1, failures: [] }]);
});

test('a summary does not mention failures from before the queue was discarded', async (t) => {
	quiet(t);
	const app = queueHarness({ hasStorage: false });
	/** Takes the archives while the account is unconfirmed, which keeps them unsent, and then confirms it. */
	async function archiveThenConfirm(...threadIds) {
		app.app.account = { address: ME, status: 'unconfirmed' };
		for (const id of threadIds) {
			await archive(app, id);
		}
		app.app.account = { address: ME, status: 'confirmed' };
		app.queue.accountChanged();
		await flush();
	}
	app.app.respond = (name, [threadId]) => (threadId === 'a' ? gone() : never());
	await archiveThenConfirm('a', 'b');
	assert.equal(app.events.filter((event) => event.kind === 'failed').length, 1);

	app.queue.discard();
	await flush();
	app.app.respond = () => undefined;
	await archiveThenConfirm('c');

	assert.deepEqual(summaries(app), [{ kind: 'summary', sent: 1, failures: [] }]);
});

test('a saved record that does not fit is dropped, and the rest are sent', async (t) => {
	quiet(t);
	const storage = memoryStorage();
	const first = queueHarness({ storage, offline: true });
	await archive(first, 'a');
	storage.stores.get('queue').set('junk', { id: 'junk', operation: { type: 'explode' } });

	const second = await relaunch(storage);

	assert.deepEqual(second.names(), ['archiveThread']);
	assert.equal(storage.stores.get('queue').has('junk'), false);
});

test('erasing the saved mail erases the waiting actions', async (t) => {
	quiet(t);
	const app = queueHarness({ offline: true });
	await archive(app, 'a');

	await app.savedMail.erase();

	assert.deepEqual(app.stored(), []);
	assert.equal(app.queue.discard(), 1);
	assert.deepEqual(app.queue.waiting(), []);
});

test('one action renders the list once, whether sent at once or later', async (t) => {
	quiet(t);
	for (const offline of [false, true]) {
		const app = queueHarness({ offline });
		const before = app.app.renders;

		await app.actions.archiveBundle('g');
		await flush();

		assert.equal(app.app.renders - before, 1, `offline: ${offline}`);
	}
});

test('a star that waits to be sent can be toggled back', async (t) => {
	quiet(t);
	const app = queueHarness({ offline: true });
	let pending;
	const { createThreadListStore } = await import('../src/frontend/thread_list_store.js');
	const store = createThreadListStore({ now: () => NOW, render: (view, pendingStars) => { pending = pendingStars; } });
	store.snapshotReceived(FACTS, store.snapshotRequested());

	const settle = store.begin([{ type: 'set-starred', threadId: 'a', starred: true }]);
	assert.deepEqual([...pending], ['a']);
	settle(() => 'waiting');

	assert.deepEqual([...pending], []);
	assert.equal(app.shown().includes('a'), true);
});

const CAPTURED = { thread: thread('a'), hideUntil: { type: 'when-i-have-time', hiddenOn: NOW } };
const SEEN = ['m-a'];
const HIDE = { type: 'timestamp', value: NOW };
const EVERY_OPERATION = {
	archive: { threadId: 'a', seen: SEEN, captured: CAPTURED },
	trash: { threadId: 'a', seen: SEEN, captured: null },
	spam: { threadId: 'a', seen: SEEN, captured: CAPTURED },
	move: { threadId: 'a', labelId: 'L', seen: SEEN, sawLabel: false, captured: CAPTURED },
	unarchive: { threadId: 'a', captured: CAPTURED },
	untrash: { threadId: 'a', captured: CAPTURED },
	unspam: { threadId: 'a', captured: CAPTURED },
	unmove: { threadId: 'a', labelId: 'L', addedLabelIds: null, captured: CAPTURED },
	hide: { threadId: 'a', value: HIDE, seenThrough: NOW },
	star: { threadId: 'a', seen: SEEN },
	unstar: { threadId: 'a', seen: null },
	noReplyNeeded: { threadId: 'a', seen: SEEN, captured: CAPTURED },
	unmarkNoReplyNeeded: { threadId: 'a', captured: CAPTURED },
	notARealReply: { threadId: 'a', replyMessageIds: ['r'], captured: CAPTURED },
	unmarkNotARealReply: { threadId: 'a', messageIds: null, replyMessageIds: ['r'], captured: CAPTURED },
	createBundle: { bundleId: 'x', threadIds: ['a', 'b'] },
	editBundle: { bundleId: 'x', threadIds: ['a', 'b'], mergeBundleIds: ['y'] },
	ungroup: { bundleId: 'x', threadIds: ['a', 'b'] },
	archiveBundle: { bundleId: 'x', seen: { a: SEEN }, captured: [CAPTURED] },
	labelBundle: { bundleId: 'x', labelId: 'L', seen: { a: SEEN } },
	hideBundle: { bundleId: 'x', value: { type: 'when-i-have-time' }, seenThrough: { a: NOW } },
};

test('the operations above are all of them', () => {
	assert.deepEqual(Object.keys(EVERY_OPERATION).sort(), operationSchema.options.map((option) => option.shape.type.value).sort());
});

for (const [type, fields] of Object.entries(EVERY_OPERATION)) {
	test(`${type} survives saving, and sends one request`, async () => {
		const operation = { type, ...fields };
		assert.deepEqual(operationSchema.parse(JSON.parse(JSON.stringify(operation))), operation);
		const sent = [];
		const appApi = new Proxy({}, { get: (target, name) => async () => { sent.push(name); return { ok: true, value: {} }; } });

		await requestOf(operation, appApi)();

		assert.equal(sent.length, 1);
	});
}

for (const [name, change] of [
	['the connection', (app) => app.queue.connectionChanged()],
	['the account', (app) => app.queue.accountChanged()],
	['Nailbox being reachable again', (app) => app.queue.resume()],
]) {
	test(`subscribers are told of a change to ${name}`, async (t) => {
		quiet(t);
		const app = queueHarness({ offline: true });
		await archive(app, 'a');
		let told = 0;
		app.queue.subscribe(() => { told += 1; });

		change(app);

		assert.ok(told > 0);
	});
}

test('not reaching Nailbox is not an error of the change', async (t) => {
	quiet(t);
	const app = queueHarness();
	app.app.respond = () => unreachable();
	await archive(app, 'a');

	assert.equal(app.queue.waiting()[0].lastError, null);
});

test('an action refused as meant for another account waits for the account to be checked', async (t) => {
	quiet(t);
	const app = queueHarness();
	app.app.respond = () => refused(409, 'Not done: another Gmail account is connected now.', 'ACCOUNT_MISMATCH');

	assert.deepEqual(await archive(app, 'a'), { ok: true });
	await archive(app, 'b');

	assert.equal(app.calls.length, 1);
	assert.equal(app.queue.waitingCount(), 2);
	assert.equal(app.queue.waiting()[0].lastError, null);
	assert.deepEqual(app.events.map((event) => event.kind), ['account-check-needed']);
	// Never carried out, so undoing it sends nothing.
	assert.deepEqual(app.queue.waiting()[0].alsoUndoes, []);

	app.app.respond = () => undefined;
	app.queue.accountChanged();
	await app.elapse(5_000);

	assert.equal(app.queue.waitingCount(), 0);
});

test('each action is sent as the account it was made under', async (t) => {
	quiet(t);
	const app = queueHarness();

	await archive(app, 'a');

	assert.deepEqual(app.accounts, [ME]);
});

/** An action taken offline and undone while the device's storage rejects `failing`. */
async function undoneWithFailingStorage(t, failing) {
	quiet(t);
	const storage = memoryStorage();
	const app = queueHarness({ storage, offline: true });
	await archive(app, 'a');
	storage.fail = new Set(failing);
	await app.last().action.onClick();
	await flush();
	return { storage, app };
}

/** Lets every retry that is due over the next minute happen. */
async function retries(app) {
	for (let second = 0; second < 60; second++) {
		await app.elapse(1_000);
	}
}

const STILL_THERE = 'Couldn\'t remove the undone change from this device, so it may still be sent: Archive "Subject a".';

for (const failing of [['update', 'write'], ['update'], ['write']]) {
	test(`an undone action is not sent by a later launch once the storage works again (${failing.join(' and ')} failed)`, async (t) => {
		const { storage, app } = await undoneWithFailingStorage(t, failing);
		assert.equal(app.last().message, 'Undone. Nothing was sent.');

		storage.fail = new Set();
		await app.elapse(1_000);

		const later = await relaunch(storage);
		assert.deepEqual(later.calls, []);
	});
}

test('an undone action that cannot be removed is reported, and removed once the storage works', async (t) => {
	const { storage, app } = await undoneWithFailingStorage(t, ['update', 'write']);
	await retries(app);
	assert.deepEqual(app.announcements.filter((one) => one.message === STILL_THERE).length, 1);
	app.app.offline = false;
	app.queue.resume();
	await flush();
	assert.deepEqual(app.calls, []);

	storage.fail = new Set();
	await app.queue.sync();
	await flush();

	assert.deepEqual(app.stored(), []);
	assert.deepEqual(app.queue.waiting(), []);
});

test('a failed action that cannot be removed is reported as one that may be tried again', async (t) => {
	quiet(t);
	const storage = memoryStorage();
	const app = queueHarness({ storage });
	app.app.respond = () => {
		storage.fail = new Set(['write']);
		return gone();
	};

	await archive(app, 'a');
	await retries(app);

	assert.equal(app.last().message, 'Couldn\'t remove a failed change from this device, so it may be tried again: Archive "Subject a".');
});

test('an action made before the saved queue was read goes after the saved ones', async (t) => {
	quiet(t);
	const storage = memoryStorage();
	const first = queueHarness({ storage, offline: true });
	await first.actions.setStarred({ threadId: 'b', starred: true });
	await first.actions.setStarred({ threadId: 'a', starred: true });

	// The clock has been set back, so wall-clock time says these came first.
	const second = queueHarness({ storage, offline: true });
	second.app.now = NOW - 3_600_000;
	await second.actions.setStarred({ threadId: 'a', starred: false });
	await archive(second, 'c');
	await second.queue.load();
	await flush();
	const order = ['Star "Subject b"', 'Star "Subject a"', 'Unstar "Subject a"', 'Archive "Subject c"'];
	assert.deepEqual(second.queue.waiting().map((one) => one.description), order);

	const third = await relaunch(storage, { offline: true });
	assert.deepEqual(third.queue.waiting().map((one) => one.description), order);

	third.app.offline = false;
	third.queue.resume();
	await flush();
	assert.deepEqual(third.calls.filter(([, id]) => id === 'a').map(([name]) => name), ['starThread', 'unstarThread']);
});

test('setting the clock back does not reorder the actions on a thread', async (t) => {
	quiet(t);
	const app = queueHarness({ offline: true });
	await app.actions.setStarred({ threadId: 'a', starred: true });
	app.app.now -= 3_600_000;
	await app.actions.setStarred({ threadId: 'a', starred: false });

	app.app.offline = false;
	app.queue.resume();
	await flush();

	assert.deepEqual(app.names(), ['starThread', 'unstarThread']);
});

test('an Undo from a tab that had not seen the renumbering still follows what it undoes', async (t) => {
	quiet(t);
	const storage = memoryStorage();
	const first = queueHarness({ storage, offline: true });
	for (const id of ['b', 'c', 'd']) {
		await archive(first, id);
	}
	// Saved as made before its tab had read the queue, so with a low number.
	const early = queueHarness({ storage, offline: true });
	early.app.respond = () => unreachable();
	await early.actions.setStarred({ threadId: 'a', starred: true });
	const other = await relaunch(storage, { offline: true });
	await early.queue.load();
	await flush();
	const star = other.queue.waiting().find((one) => one.operation.type === 'star');
	const records = storage.stores.get('queue');
	// As if the request had been made, so that undoing it takes a reverse.
	records.set(star.id, { ...records.get(star.id), progress: { kind: 'attempted' } });
	await other.queue.sync();
	other.queue.undo(star.id);
	await flush();

	const later = await relaunch(storage);

	assert.deepEqual(later.calls.filter(([, id]) => id === 'a').map(([name]) => name), ['starThread', 'unstarThread']);
});

test('a clock set back does not hold up a retry for long', async (t) => {
	quiet(t);
	const app = queueHarness();
	app.app.respond = () => refused(429, 'Gmail is limiting requests.', 'GMAIL_RATE_LIMITED');
	await archive(app, 'a');

	app.app.respond = () => undefined;
	app.app.now -= 86_400_000;
	// Anything that sets off sending; the harness's timers follow the wall clock, unlike real ones.
	app.queue.connectionChanged();
	await flush();

	assert.equal(app.queue.waitingCount(), 0);
});

test('a clock set back does not keep a sent action applied for good', async (t) => {
	quiet(t);
	const storage = memoryStorage();
	const app = queueHarness({ storage });
	await archive(app, 'a');
	await flush();

	app.app.now -= 86_400_000;
	app.queue.mailboxSaved(app.app.now);
	await app.elapse(1_000);
	app.queue.mailboxSaved(app.app.now);
	await flush();

	assert.deepEqual(app.stored(), []);
});

test('a clock set back does not make a later hide count as a repeated tap', async (t) => {
	quiet(t);
	const app = queueHarness({ offline: true });
	const hide = () => app.actions.hideThread('a', { type: 'when-i-have-time' }, { messageIds: ['m-a'], lastReceived: 1 });
	await hide();
	app.app.now -= 86_400_000;

	await hide();

	assert.equal(app.queue.waitingCount(), 2);
});

/** Archive all of bundle g, answered that t2 had already left the inbox. */
const archivedWithOneAlreadyOut = () => ok({ threadIds: ['t1', 't2'], skippedThreadIds: [], failedThreadIds: [], retryableThreadIds: [], alreadyOutThreadIds: ['t2'] });
const restored = (app) => app.calls.filter(([name]) => name === 'unarchiveThread').map(([, id]) => id).toSorted();

test('undoing Archive all leaves out of the inbox what had already left it', async (t) => {
	quiet(t);
	const app = queueHarness();
	app.app.respond = (name) => (name === 'archiveBundle' ? archivedWithOneAlreadyOut() : undefined);
	await app.actions.archiveBundle('g');

	await app.last().action.onClick();
	await flush();

	assert.deepEqual(restored(app), ['t1']);
});

test('the same holds when Undo was asked for before the answer', async (t) => {
	quiet(t);
	const app = queueHarness();
	let answer;
	app.app.respond = (name) => (name === 'archiveBundle' ? new Promise((resolve) => { answer = resolve; }) : undefined);
	void app.actions.archiveBundle('g');
	await flush();
	app.queue.undo(app.queue.waiting()[0].id);

	answer(archivedWithOneAlreadyOut());
	await flush();

	assert.deepEqual(restored(app), ['t1']);
	assert.equal(app.queue.waitingCount(), 0);
});

test('after a lost answer, undoing Archive all restores all of them', async (t) => {
	quiet(t);
	const app = queueHarness();
	app.app.respond = () => unreachable();
	await app.actions.archiveBundle('g');
	app.app.respond = (name) => (name === 'archiveBundle' ? archivedWithOneAlreadyOut() : undefined);
	app.queue.resume();
	await flush();

	app.queue.undo(app.stored()[0].id);
	await flush();

	assert.deepEqual(restored(app), ['t1', 't2']);
});
