/** The client says what the user had seen, and shows what the server then kept. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAppApi } from '../src/frontend/api.js';
import { UNMONITORED } from './support/unmonitored.js';
import { seenInViewer } from '../src/frontend/seen_thread.js';
import { seenOf, shownThreadOf, updatedView } from '../src/frontend/thread_view_update.js';
import { message, threadData } from './support/thread_data_fixtures.js';
import { createThreadActionController } from './support/action_controller.js';
import { createThreadListStore } from '../src/frontend/thread_list_store.js';
import { createThreadViewerController } from '../src/frontend/thread_viewer_controller.js';
import { mailboxView } from '../src/shared/mailbox.js';
import { bundle, HOUR, mailbox, NOW, rowIds, thread } from './support/mailbox_fixtures.js';

const FACTS = mailbox(
	[thread('a'), thread('t1'), thread('t2'), thread('t3')],
	{ bundles: [bundle('g', ['t1', 't2', 't3'])] },
);

/** The real controller, list and API client, over a server that answers as `respond` says. */
function client(t, respond = () => ({ status: 200, body: {} }), facts = FACTS) {
	const requests = [];
	t.mock.method(globalThis, 'fetch', async (url, options) => {
		const sent = { url, body: options.body === undefined ? undefined : JSON.parse(options.body) };
		requests.push(sent);
		const { status, body } = respond(sent);
		return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
	});
	t.mock.method(console, 'error', () => {});
	// Hiding is stamped with the clock, which must agree with the fixtures' times.
	t.mock.method(Date, 'now', () => NOW);
	const threadList = createThreadListStore({ now: () => NOW, render: () => {} });
	threadList.snapshotReceived(facts, threadList.snapshotRequested());
	const announcements = [];
	const messengerGetter = () => ({
		error: (message) => announcements.push({ type: 'error', message }),
		info(message) {
			announcements.push({ type: 'info', message });
			return { update: (update) => announcements.push(update) };
		},
	});
	const appApi = createAppApi(UNMONITORED);
	return {
		requests,
		announcements,
		threadList,
		appApi,
		messengerGetter,
		controller: createThreadActionController({ appApi, messengerGetter, threadList, refreshThreadList: () => {}, isOffline: () => false, refuseWhileOffline: () => false }),
		shown: () => [...new Set(rowIds(mailboxView(threadList.mailbox(), NOW, 10)))].toSorted(),
		last: () => announcements.at(-1),
	};
}

const REFUSAL = { code: 'UNSEEN_MESSAGES', humanErrorMessage: 'Not archived: a new message arrived in this thread.' };

test('a refused action brings the row back and shows why', async (t) => {
	const app = client(t, () => ({ status: 409, body: REFUSAL }));

	await app.controller.archiveThread('a', app.controller.seenInList('a'));

	assert.deepEqual(app.requests.map((request) => request.body), [{ seenMessageIds: ['m-a'] }]);
	assert.deepEqual(app.shown(), ['a', 'g']);
	assert.equal(app.last().type, 'error');
	assert.equal(app.last().message, REFUSAL.humanErrorMessage);
});

test('a late-safe request says which messages the user saw', async (t) => {
	const app = client(t, () => ({ status: 200, body: { addedLabelIds: [] } }));

	await app.controller.setStarred({ threadId: 'a', starred: true });
	await app.controller.markNoReplyNeeded({ threadId: 'a' });
	await app.controller.moveThreadToLabel('a', 'Label_1', app.controller.seenInList('a'));

	assert.deepEqual(app.requests.map((request) => request.body), [
		{ seenMessageIds: ['m-a'] },
		{ seenMessageIds: ['m-a'] },
		{ labelId: 'Label_1', seenMessageIds: ['m-a'], sawLabel: false },
	]);
});

test('nothing is sent for a thread the client has seen nothing of', async (t) => {
	const app = client(t);

	const results = [
		await app.controller.archiveThread('gone', app.controller.seenInList('gone')),
		await app.controller.deleteThread('a', null),
		await app.controller.markThreadAsSpam('a', null),
		await app.controller.moveThreadToLabel('a', 'Label_1', null),
		await app.controller.archiveBundle('no-such-bundle'),
	];

	assert.deepEqual(results.map((result) => result.ok), [false, false, false, false, false]);
	assert.deepEqual(app.requests, []);
	assert.equal(app.last().type, 'error');
	assert.deepEqual(app.shown(), ['a', 'g']);
});

test('the viewer sends the messages it displayed, even if the mailbox has newer ones', async (t) => {
	const facts = mailbox([thread('a', { messageIds: ['m1', 'm2'], lastUpdated: NOW })]);
	const app = client(t, undefined, facts);
	const viewer = createThreadViewerController({
		appApi: app.appApi,
		getThreadData: async () => { throw new Error('unused'); },
		messengerGetter: app.messengerGetter,
		threadActionController: app.controller,
		isOffline: () => false,
		refuseWhileOffline: () => false,
	});

	await viewer.archiveCurrentThread({ threadId: 'a', seen: seenInViewer([{ messageId: 'm1', date: NOW - HOUR }]), hideModal() {} });

	assert.deepEqual(app.requests.map((request) => request.body), [{ seenMessageIds: ['m1'] }]);
});

test('the viewer stays open, and nothing is sent, before it shows a message', async (t) => {
	const app = client(t);
	const viewer = createThreadViewerController({
		appApi: app.appApi,
		getThreadData: async () => { throw new Error('unused'); },
		messengerGetter: app.messengerGetter,
		threadActionController: app.controller,
		isOffline: () => false,
		refuseWhileOffline: () => false,
	});
	let closed = false;

	await viewer.deleteCurrentThread({ threadId: 'a', seen: seenInViewer([]), hideModal() { closed = true; } });

	assert.equal(closed, false);
	assert.deepEqual(app.requests, []);
	assert.equal(app.last().type, 'error');
});

test('what the viewer has seen reaches as far as the newest message it displays', () => {
	assert.deepEqual(
		seenInViewer([{ messageId: 'm1', date: 20 }, { messageId: 'm2', date: 10 }]),
		{ messageIds: ['m1', 'm2'], lastUpdated: 20 },
	);
});

const removal = (threadIds, skippedThreadIds = [], failedThreadIds = []) => () => (
	{ status: 200, body: { threadIds, skippedThreadIds, failedThreadIds } }
);

test('Archive all brings back the skipped thread, and Undo restores just the archived ones', async (t) => {
	const app = client(t, (request) => (
		request.url.endsWith('/archive') ? removal(['t1', 't3'], ['t2'])() : { status: 200, body: {} }
	));

	await app.controller.archiveBundle('g');

	assert.deepEqual(app.requests[0].body, { seenMessageIdsByThreadId: { t1: ['m-t1'], t2: ['m-t2'], t3: ['m-t3'] } });
	assert.deepEqual(app.shown(), ['a', 't2']);
	assert.equal(app.last().type, 'success');
	assert.equal(app.last().message, 'Archived 2 threads. 1 was kept: a new message arrived.');

	await app.last().action.onClick();

	assert.deepEqual(app.requests.slice(1).map((request) => request.url), ['/api/threads/t1/unarchive', '/api/threads/t3/unarchive']);
	assert.deepEqual(app.shown(), ['a', 't1', 't2', 't3']);
});

test('a bundle whose members were all kept is reported as an error without Undo', async (t) => {
	const app = client(t, removal([], ['t1', 't2', 't3']));

	const result = await app.controller.archiveBundle('g');

	assert.equal(result.ok, false);
	assert.deepEqual(app.shown(), ['a', 'g']);
	assert.equal(app.last().type, 'error');
	assert.equal(app.last().message, 'Nothing was archived. 3 were kept: new messages arrived.');
	assert.equal(app.last().action, null);
});

test('Label all says which members failed, and brings them back', async (t) => {
	const app = client(t, removal(['t1', 't2'], [], ['t3']));

	await app.controller.labelBundle('g', 'Label_1', app.controller.seenInBundle('g'));

	assert.equal(app.requests[0].body.labelId, 'Label_1');
	assert.deepEqual(app.shown(), ['a', 't3']);
	assert.equal(app.last().type, 'error');
	assert.equal(app.last().message, 'Labeled 2 threads. 1 failed.');
});

test('a hidden thread shows again at once if the mailbox has something the user had not seen', async (t) => {
	const app = client(t);
	const seen = app.controller.seenInList('a');

	await app.controller.hideThread('a', { type: 'when-i-have-time' }, { ...seen, lastUpdated: seen.lastUpdated - 1 });

	assert.equal(app.requests[0].body.seenThrough, seen.lastUpdated - 1);
	// Unseen, so listed as updated rather than as "when I have time".
	const row = mailboxView(app.threadList.mailbox(), NOW, 10).flatMap((group) => group.items).find((item) => item.threadId === 'a');
	assert.equal(row.visibility, 'updated');
});

test('a thread hidden until later stays hidden when nothing is new', async (t) => {
	const app = client(t);

	await app.controller.hideThread('a', { type: 'timestamp', value: NOW + HOUR }, app.controller.seenInList('a'));
	await app.controller.hideBundle('g', { type: 'timestamp', value: NOW + HOUR }, app.controller.seenInBundle('g'));

	assert.deepEqual(app.shown(), []);
	assert.deepEqual(app.requests[1].body.seenThroughByThreadId, { t1: NOW - HOUR, t2: NOW - HOUR, t3: NOW - HOUR });
});

test('nothing is hidden when it is unknown what the user saw', async (t) => {
	t.mock.method(console, 'error', () => {});
	const app = client(t);
	const before = app.shown();

	for (const hide of [
		() => app.controller.hideThread('a', { type: 'when-i-have-time' }, null),
		() => app.controller.hideBundle('g', { type: 'when-i-have-time' }, new Map()),
	]) {
		assert.equal((await hide()).ok, false);
		assert.equal(app.last().type, 'error');
	}

	assert.deepEqual(app.requests, []);
	assert.deepEqual(app.shown(), before);
});

test('hiding a bundle leaves a member the user has not seen where it is', async (t) => {
	const app = client(t);
	const seen = new Map([...app.controller.seenInBundle('g')].filter(([threadId]) => threadId !== 't3'));

	await app.controller.hideBundle('g', { type: 'timestamp', value: NOW + HOUR }, seen);

	assert.deepEqual(Object.keys(app.requests[0].body.seenThroughByThreadId), ['t1', 't2']);
	const t3 = mailboxView(app.threadList.mailbox(), NOW, 10).flatMap((group) => group.items).find((item) => item.type === 'bundle');
	assert.ok(t3.threadIds.includes('t3'));
	assert.equal(app.threadList.mailbox().hideUntils.t3, undefined);
});

test('an action before an arrival has been on screen sends only what was seen', async (t) => {
	const facts = mailbox([thread('a', { messageIds: ['m1', 'm2'], lastUpdated: NOW })]);
	const app = client(t, undefined, facts);
	const viewer = createThreadViewerController({
		appApi: app.appApi,
		getThreadData: async () => { throw new Error('unused'); },
		messengerGetter: app.messengerGetter,
		threadActionController: app.controller,
		isOffline: () => false,
		refuseWhileOffline: () => false,
	});
	const download = (...messages) => threadData([], { messages });
	const first = message('m1', { date: NOW - HOUR });
	const view = updatedView(shownThreadOf(download(first)), download(first, message('m2', { date: NOW })));

	assert.deepEqual(seenOf(view), { messageIds: ['m1'], lastUpdated: NOW - HOUR });
	await viewer.archiveCurrentThread({ threadId: 'a', seen: seenOf(view), hideModal() {} });

	assert.deepEqual(app.requests.map((request) => request.body), [{ seenMessageIds: ['m1'] }]);
});
