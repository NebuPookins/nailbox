import test from 'node:test';
import assert from 'node:assert/strict';

import { Message } from '../models/message.js';
import { emptyFollowUpState, followUpFactsOf, ignoreReplies, markNoReplyNeeded, clearNoReplyNeeded, unignoreReplies } from '../src/shared/follow_up.js';
import registerFollowUpRoutes from '../src/server/routes/follow_up_routes.js';
import registerThreadActionRoutes from '../src/server/routes/thread_action_routes.js';

function createFakeApp() {
	const routes = [];
	return {
		get(path, handler) { routes.push({ method: 'GET', path, handler }); },
		post(path, handler) { routes.push({ method: 'POST', path, handler }); },
		routes,
	};
}

function createFakeResponse() {
	return {
		body: undefined,
		statusCode: null,
		send(payload) { this.body = payload; return this; },
		sendStatus(statusCode) { this.statusCode = statusCode; return this; },
		status(statusCode) { this.statusCode = statusCode; return this; },
	};
}

function handlerFor(app, suffix) {
	const route = app.routes.find((entry) => entry.method === 'POST' && String(entry.path) === `/^\\/api\\/threads\\/([a-z0-9]+)\\/${suffix}$/`);
	assert.ok(route, `Expected route for ${suffix}`);
	return route.handler;
}

function createFollowUps(initial = emptyFollowUpState(0)) {
	let state = initial;
	return {
		read: () => state,
		markNoReplyNeeded: async (threadId, messageId) => { state = markNoReplyNeeded(state, threadId, messageId); },
		clearNoReplyNeeded: async (threadId) => { state = clearNoReplyNeeded(state, threadId); },
		ignoreReplies: async (threadId, messageIds) => { state = ignoreReplies(state, threadId, messageIds); },
		unignoreReplies: async (threadId, messageIds) => { state = unignoreReplies(state, threadId, messageIds); },
	};
}

const SENT = { id: 's1', threadId: 'abc123', labelIds: ['SENT'], internalDate: '100', payload: { headers: [{ name: 'From', value: 'me@example.com' }, { name: 'To', value: 'alice@example.com' }] } };
const AUTOREPLY = { id: 'r1', threadId: 'abc123', labelIds: ['INBOX'], internalDate: '200', payload: { headers: [{ name: 'From', value: 'alice@example.com' }, { name: 'To', value: 'me@example.com' }] } };

const SEEN_BODY = { seenMessageIds: ['s1', 'r1'] };

function registerWith(messages, followUps, notifications = []) {
	const app = createFakeApp();
	const models = messages.map((data) => new Message(data));
	registerFollowUpRoutes(app, {
		followUps,
		logger: { error() {}, info() {}, warn() {} },
		notifyThreadsChanged: (reason) => notifications.push(reason),
		threadService: { cachedFollowUpFacts: async () => followUpFactsOf(models) },
	});
	return app;
}

test('"No reply needed" stops tracking my latest message, and Undo resumes it', async () => {
	const followUps = createFollowUps();
	const notifications = [];
	const app = registerWith([SENT], followUps, notifications);

	const res = createFakeResponse();
	await handlerFor(app, 'no-reply-needed')({ params: ['abc123'], body: SEEN_BODY }, res);
	assert.equal(res.statusCode, 200);
	assert.deepEqual(followUps.read().noReplyNeeded, { abc123: 's1' });

	const undoRes = createFakeResponse();
	await handlerFor(app, 'no-reply-needed\\/undo')({ params: ['abc123'] }, undoRes);
	assert.equal(undoRes.statusCode, 200);
	assert.deepEqual(followUps.read().noReplyNeeded, {});
	assert.deepEqual(notifications, ['follow-up-changed', 'follow-up-changed']);
});

test('"No reply needed" is refused on a thread that is not awaiting a reply', async () => {
	const app = registerWith([SENT, AUTOREPLY], createFollowUps());
	const res = createFakeResponse();

	await handlerFor(app, 'no-reply-needed')({ params: ['abc123'], body: SEEN_BODY }, res);

	assert.equal(res.statusCode, 409);
});

test('"Not a real reply" ignores the replies to my latest message and returns them for Undo', async () => {
	const followUps = createFollowUps();
	const app = registerWith([SENT, AUTOREPLY], followUps);

	const res = createFakeResponse();
	await handlerFor(app, 'not-a-real-reply')({ params: ['abc123'], body: { messageIds: ['r1'] } }, res);
	assert.equal(res.statusCode, 200);
	assert.deepEqual(res.body, { messageIds: ['r1'] });
	assert.deepEqual(followUps.read().notRealReplies, { abc123: ['r1'] });

	const again = createFakeResponse();
	await handlerFor(app, 'not-a-real-reply')({ params: ['abc123'], body: { messageIds: ['r1'] } }, again);
	assert.equal(again.statusCode, 200);
	assert.deepEqual(again.body, { messageIds: ['r1'] });

	const undoRes = createFakeResponse();
	await handlerFor(app, 'not-a-real-reply\\/undo')({ params: ['abc123'], body: { messageIds: ['r1'] } }, undoRes);
	assert.equal(undoRes.statusCode, 200);
	assert.deepEqual(followUps.read().notRealReplies, {});
});

test('Done on a thread awaiting a reply keeps it cached with fresh labels and takes it out of its bundle', async () => {
	const app = createFakeApp();
	const gmailPaths = [];
	const savedPayloads = [];
	let deleteCalled = false;
	const bundles = {
		data: { b1: { bundleId: 'b1', threadIds: ['abc123', 'def456', 'ghi789'] } },
		getBundleForThread(threadId) { return Object.values(this.data).find((bundle) => bundle.threadIds.includes(threadId)); },
		updateBundle(bundleId, threadIds) { this.data[bundleId] = { bundleId, threadIds }; },
		deleteBundle(bundleId) { delete this.data[bundleId]; },
		save: async () => {},
	};
	registerThreadActionRoutes(app, {
		bundles,
		lastRefresheds: {},
		logger: { error() {}, info() {}, warn() {} },
		threadRepository: {
			deleteThread: async () => { deleteCalled = true; return true; },
			readDeletionCount: () => 0,
		},
		threadService: {
			isThreadAwaitingReply: async () => true,
			saveThreadPayload: async ({ threadPayload }) => { savedPayloads.push(threadPayload); return { status: 200, changed: true }; },
		},
		async withGmailApi(_res, callback) {
			return callback(async ({ path }) => {
				gmailPaths.push(path);
				return path === '/threads/abc123' ? { id: 'abc123', messages: [] } : { id: 'gmail-response' };
			});
		},
	});
	const res = createFakeResponse();

	await handlerFor(app, 'archive')({ params: ['abc123'], body: { seenMessageIds: ['m1'] } }, res);

	assert.equal(res.statusCode, 200);
	assert.equal(deleteCalled, false);
	assert.deepEqual(gmailPaths, ['/threads/abc123', '/threads/abc123/modify', '/threads/abc123']);
	assert.deepEqual(savedPayloads.map((payload) => payload.id), ['abc123']);
	assert.deepEqual(bundles.data.b1.threadIds, ['def456', 'ghi789']);
});
