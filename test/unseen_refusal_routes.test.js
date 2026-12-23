/** The routes that take threads out of the inbox refuse to bury messages the user hasn't seen. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { BundleData } from '../models/bundle.js';
import registerBundleRoutes from '../src/server/routes/bundle_routes.js';
import registerThreadActionRoutes from '../src/server/routes/thread_action_routes.js';

/**
 * The routes over a fake Gmail and cache. Each thread in `threads` has the
 * message "old<id>", plus "new<id>" if listed in `withReply`. Changing a
 * thread in `failing` rejects.
 */
function app({ threads = ['a'], withReply = [], failing = [], sentOnly = [] } = {}) {
	const routes = [];
	const register = (method) => (path, handler) => routes.push({ method, path, handler });
	const fakeApp = { get: register('GET'), post: register('POST'), put: register('PUT'), delete: register('DELETE') };
	const changed = [];
	const refreshed = [];
	const removed = [];
	const notifications = [];
	const bundles = new BundleData(threads.length < 2 ? {} : { g: { bundleId: 'g', threadIds: [...threads], createdAt: 1 } });
	bundles.save = async () => {};
	const gmail = async ({ method, path, query }) => {
		const threadId = path.split('/')[2];
		if (method === 'POST') {
			if (failing.includes(threadId)) {
				throw new Error(`Gmail failed for ${threadId}`);
			}
			changed.push(threadId);
			return { id: threadId };
		}
		if (query.format === 'full') {
			return { id: threadId };
		}
		return {
			id: threadId,
			messages: [
				{ id: `old${threadId}`, labelIds: ['INBOX'] },
				...(withReply.includes(threadId) ? [{ id: `new${threadId}`, labelIds: ['INBOX', 'UNREAD'] }] : []),
				...(sentOnly.includes(threadId) ? [{ id: `mine${threadId}`, labelIds: ['SENT'] }] : []),
			],
		};
	};
	const dependencies = {
		bundles,
		lastRefresheds: {},
		logger: { error() {}, info() {}, warn() {} },
		notifyThreadsChanged: (reason) => notifications.push(reason),
		threadRepository: {
			readDeletionCount: () => 0,
			readSummary: async () => ({ labelIds: ['INBOX'] }),
			deleteThread: async (threadId) => { removed.push(threadId); return true; },
		},
		threadService: {
			isThreadAwaitingReply: async () => false,
			saveThreadPayload: async ({ threadPayload }) => { refreshed.push(threadPayload.id); return { status: 200, changed: true }; },
		},
		withGmailApi: (_res, callback) => callback(gmail),
	};
	registerThreadActionRoutes(fakeApp, dependencies);
	registerBundleRoutes(fakeApp, dependencies);

	async function post(matches, request) {
		const route = routes.find((entry) => entry.method === 'POST' && matches(entry.path));
		const res = {
			statusCode: null,
			body: undefined,
			status(code) { this.statusCode = code; return this; },
			send(body) { this.body = body; return this; },
			sendStatus(code) { this.statusCode = code; return this; },
		};
		await route.handler(request, res);
		return res;
	}

	return {
		changed,
		refreshed,
		removed,
		notifications,
		bundles,
		postThread: (verb, body) => post((path) => path instanceof RegExp && String(path).endsWith(`)\\/${verb}$/`), { params: ['a'], body }),
		postBundle: (verb, body) => post((path) => path === `/api/bundles/:bundleId/${verb}`, { params: { bundleId: 'g' }, body }),
	};
}

const ROUTES = [['archive', {}], ['trash', {}], ['spam', {}], ['move', { labelId: 'Label_1' }]];

for (const [verb, extra] of ROUTES) {
	test(`${verb} refuses a thread with an unseen message`, async () => {
		const server = app({ withReply: ['a'] });

		const res = await server.postThread(verb, { ...extra, seenMessageIds: ['olda'] });

		assert.equal(res.statusCode, 409);
		assert.equal(res.body.code, 'UNSEEN_MESSAGES');
		assert.match(res.body.humanErrorMessage, /^Not .*: a new message arrived in this thread\.$/);
		assert.deepEqual(server.changed, []);
		assert.deepEqual(server.removed, []);
		assert.deepEqual(server.refreshed, ['a']);
		assert.equal(server.notifications.length, 1);
	});

	test(`${verb} goes ahead when everything from others was seen`, async () => {
		const server = app({ withReply: ['a'], sentOnly: ['a'] });

		const res = await server.postThread(verb, { ...extra, seenMessageIds: ['olda', 'newa'] });

		assert.equal(res.statusCode, 200);
		assert.deepEqual(server.changed, ['a']);
		assert.deepEqual(server.removed, ['a']);
	});

	test(`${verb} rejects a request without well-formed seenMessageIds`, async () => {
		const server = app();
		for (const seen of [{}, { seenMessageIds: 'olda' }, { seenMessageIds: [1] }, { seenMessageIds: ['OLDA'] }, { seenMessageIds: [''] }]) {
			const res = await server.postThread(verb, { ...extra, ...seen });

			assert.equal(res.statusCode, 400, JSON.stringify(seen));
		}
		assert.equal((await server.postThread(verb, undefined)).statusCode, 400);
		assert.deepEqual(server.changed, []);
	});
}

const BUNDLE_ROUTES = [['archive', {}], ['label', { labelId: 'Label_1' }]];
const seenOld = (...threadIds) => ({ seenMessageIdsByThreadId: Object.fromEntries(threadIds.map((id) => [id, [`old${id}`]])) });

for (const [verb, extra] of BUNDLE_ROUTES) {
	test(`bundle ${verb} skips members with unseen messages or that the client didn't send`, async () => {
		const server = app({ threads: ['a', 'b', 'c', 'd'], withReply: ['b'] });

		const res = await server.postBundle(verb, { ...extra, ...seenOld('a', 'b', 'd') });

		assert.equal(res.statusCode, 200);
		assert.deepEqual(res.body, { threadIds: ['a', 'd'], skippedThreadIds: ['b', 'c'], failedThreadIds: [] });
		assert.deepEqual(server.changed.toSorted(), ['a', 'd']);
		assert.deepEqual(server.removed.toSorted(), ['a', 'd']);
		assert.deepEqual(server.refreshed, ['b']);
		assert.deepEqual(server.bundles.getBundle('g').threadIds, ['b', 'c']);
		assert.equal(server.notifications.length, 1);
	});

	test(`bundle ${verb} changes nothing when every member is skipped`, async () => {
		const server = app({ threads: ['a', 'b'], withReply: ['a', 'b'] });

		const res = await server.postBundle(verb, { ...extra, ...seenOld('a', 'b') });

		assert.equal(res.statusCode, 200);
		assert.deepEqual(res.body, { threadIds: [], skippedThreadIds: ['a', 'b'], failedThreadIds: [] });
		assert.deepEqual(server.changed, []);
		assert.deepEqual(server.refreshed, ['a', 'b']);
		assert.deepEqual(server.bundles.getBundle('g').threadIds, ['a', 'b']);
	});

	test(`bundle ${verb} reports which members failed when others left the inbox`, async () => {
		const server = app({ threads: ['a', 'b', 'c'], failing: ['b'] });

		const res = await server.postBundle(verb, { ...extra, ...seenOld('a', 'b', 'c') });

		assert.equal(res.statusCode, 200);
		assert.deepEqual(res.body, { threadIds: ['a', 'c'], skippedThreadIds: [], failedThreadIds: ['b'] });
		assert.deepEqual(server.removed.toSorted(), ['a', 'c']);
	});

	test(`bundle ${verb} fails as a whole when a change failed and nothing left the inbox`, async () => {
		const server = app({ threads: ['a', 'b'], failing: ['a', 'b'] });

		const res = await server.postBundle(verb, { ...extra, ...seenOld('a', 'b') });

		assert.equal(res.statusCode, 500);
		assert.deepEqual(server.removed, []);
	});

	test(`bundle ${verb} rejects a request without well-formed seen message ids`, async () => {
		const server = app({ threads: ['a', 'b'] });
		for (const seen of [{}, { seenMessageIdsByThreadId: ['olda'] }, { seenMessageIdsByThreadId: { a: 'olda' } }, { seenMessageIdsByThreadId: { a: ['no!'] } }]) {
			const res = await server.postBundle(verb, { ...extra, ...seen });

			assert.equal(res.statusCode, 400, JSON.stringify(seen));
		}
		assert.deepEqual(server.changed, []);
	});
}
