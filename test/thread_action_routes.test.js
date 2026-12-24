import test from 'node:test';
import assert from 'node:assert/strict';

import registerThreadActionRoutes from '../src/server/routes/thread_action_routes.js';

function createFakeApp() {
	const routes = [];
	return {
		get(path, handler) {
			routes.push({ method: 'GET', path, handler });
		},
		post(path, handler) {
			routes.push({ method: 'POST', path, handler });
		},
		routes,
	};
}

function createFakeResponse() {
	return {
		body: undefined,
		statusCode: null,
		sentStatus: null,
		send(payload) {
			this.body = payload;
			return this;
		},
		sendStatus(statusCode) {
			this.sentStatus = statusCode;
			this.statusCode = statusCode;
			return this;
		},
		status(statusCode) {
			this.statusCode = statusCode;
			return this;
		},
	};
}

const SEEN_BODY = { seenMessageIds: ['m1'] };

/** Answers the routes' read of the thread with one seen message, and passes everything else to `change`. */
function seenThreadGmail(change) {
	return async (request) => (request.method === undefined
		? { id: 'abc123', messages: [{ id: 'm1', labelIds: ['INBOX'] }] }
		: change(request));
}

/** A thread service for threads nobody is waiting on a reply to. */
const NOT_AWAITING_REPLY = {
	async isThreadAwaitingReply() {
		return false;
	},
};

function findPostHandler(app, patternText) {
	const route = app.routes.find((entry) => (
		entry.method === 'POST' &&
		entry.path instanceof RegExp &&
		String(entry.path) === patternText
	));
	assert.ok(route, `Expected route ${patternText} to be registered`);
	return route.handler;
}

test('thread trash route deletes cached thread after Gmail accepts the request', async () => {
	const app = createFakeApp();
	let deletedThreadId = null;
	registerThreadActionRoutes(app, {
		threadService: NOT_AWAITING_REPLY,
		lastRefresheds: {},
		logger: { error() {}, info() {}, warn() {} },
		threadRepository: {
			async deleteThread(threadId) {
				deletedThreadId = threadId;
				return true;
			},
		},
		async withGmailApi(_res, callback) {
			return callback(seenThreadGmail(async (request) => {
				assert.equal(request.method, 'POST');
				assert.equal(request.path, '/threads/abc123/trash');
				return { id: 'gmail-response' };
			}));
		},
	});

	const handler = findPostHandler(app, '/^\\/api\\/threads\\/([a-z0-9]+)\\/trash$/');
	const res = createFakeResponse();

	await handler({ params: ['abc123'], body: SEEN_BODY }, res);

	assert.equal(deletedThreadId, 'abc123');
	assert.equal(res.statusCode, 200);
	assert.deepEqual(res.body, { id: 'gmail-response' });
});

test('thread archive route fails if cached thread deletion fails', async () => {
	const app = createFakeApp();
	registerThreadActionRoutes(app, {
		threadService: NOT_AWAITING_REPLY,
		lastRefresheds: {},
		logger: { error() {}, info() {}, warn() {} },
		threadRepository: {
			async deleteThread() {
				return false;
			},
		},
		async withGmailApi(_res, callback) {
			return callback(seenThreadGmail(async (request) => {
				assert.equal(request.method, 'POST');
				assert.equal(request.path, '/threads/abc123/modify');
				assert.deepEqual(request.json, {
					removeLabelIds: ['INBOX'],
				});
				return { id: 'gmail-response' };
			}));
		},
	});

	const handler = findPostHandler(app, '/^\\/api\\/threads\\/([a-z0-9]+)\\/archive$/');
	const res = createFakeResponse();

	await handler({ params: ['abc123'], body: SEEN_BODY }, res);

	assert.equal(res.sentStatus, 500);
});

test('thread trash route updates bundle membership when deleting one bundled thread', async () => {
	const app = createFakeApp();
	const bundleUpdates = [];
	let saveCalls = 0;
	registerThreadActionRoutes(app, {
		threadService: NOT_AWAITING_REPLY,
		bundles: {
			getBundleForThread(threadId) {
				assert.equal(threadId, 'abc123');
				return {
					bundleId: 'bundle-1',
					threadIds: ['abc123', 'def456', 'ghi789'],
				};
			},
			updateBundle(bundleId, threadIds) {
				bundleUpdates.push({ bundleId, threadIds });
			},
			deleteBundle() {
				throw new Error('should not delete bundle');
			},
			async save() {
				saveCalls += 1;
			},
		},
		lastRefresheds: {},
		logger: { error() {}, info() {}, warn() {} },
		threadRepository: {
			async deleteThread() {
				return true;
			},
		},
		async withGmailApi(_res, callback) {
			return callback(seenThreadGmail(async () => ({ id: 'gmail-response' })));
		},
	});

	const handler = findPostHandler(app, '/^\\/api\\/threads\\/([a-z0-9]+)\\/trash$/');
	const res = createFakeResponse();

	await handler({ params: ['abc123'], body: SEEN_BODY }, res);

	assert.deepEqual(bundleUpdates, [{
		bundleId: 'bundle-1',
		threadIds: ['def456', 'ghi789'],
	}]);
	assert.equal(saveCalls, 1);
	assert.equal(res.statusCode, 200);
});

test('thread trash route deletes the bundle when deleting leaves fewer than two threads', async () => {
	const app = createFakeApp();
	const deletedBundles = [];
	let saveCalls = 0;
	registerThreadActionRoutes(app, {
		threadService: NOT_AWAITING_REPLY,
		bundles: {
			getBundleForThread(threadId) {
				assert.equal(threadId, 'abc123');
				return {
					bundleId: 'bundle-1',
					threadIds: ['abc123', 'def456'],
				};
			},
			updateBundle() {
				throw new Error('should not update bundle');
			},
			deleteBundle(bundleId) {
				deletedBundles.push(bundleId);
			},
			async save() {
				saveCalls += 1;
			},
		},
		lastRefresheds: {},
		logger: { error() {}, info() {}, warn() {} },
		threadRepository: {
			async deleteThread() {
				return true;
			},
		},
		async withGmailApi(_res, callback) {
			return callback(seenThreadGmail(async () => ({ id: 'gmail-response' })));
		},
	});

	const handler = findPostHandler(app, '/^\\/api\\/threads\\/([a-z0-9]+)\\/trash$/');
	const res = createFakeResponse();

	await handler({ params: ['abc123'], body: SEEN_BODY }, res);

	assert.deepEqual(deletedBundles, ['bundle-1']);
	assert.equal(saveCalls, 1);
	assert.equal(res.statusCode, 200);
});

test('thread spam route labels the thread as spam and deletes the cached thread', async () => {
	const app = createFakeApp();
	let deletedThreadId = null;
	registerThreadActionRoutes(app, {
		threadService: NOT_AWAITING_REPLY,
		lastRefresheds: {},
		logger: { error() {}, info() {}, warn() {} },
		threadRepository: {
			async deleteThread(threadId) {
				deletedThreadId = threadId;
				return true;
			},
		},
		async withGmailApi(_res, callback) {
			return callback(seenThreadGmail(async (request) => {
				assert.equal(request.method, 'POST');
				assert.equal(request.path, '/threads/abc123/modify');
				assert.deepEqual(request.json, {
					removeLabelIds: ['INBOX'],
					addLabelIds: ['SPAM'],
				});
				return { id: 'gmail-response' };
			}));
		},
	});

	const handler = findPostHandler(app, '/^\\/api\\/threads\\/([a-z0-9]+)\\/spam$/');
	const res = createFakeResponse();

	await handler({ params: ['abc123'], body: SEEN_BODY }, res);

	assert.equal(deletedThreadId, 'abc123');
	assert.equal(res.statusCode, 200);
	assert.deepEqual(res.body, { id: 'gmail-response' });
});

test('thread spam route fails if cached thread deletion fails', async () => {
	const app = createFakeApp();
	registerThreadActionRoutes(app, {
		threadService: NOT_AWAITING_REPLY,
		lastRefresheds: {},
		logger: { error() {}, info() {}, warn() {} },
		threadRepository: {
			async deleteThread() {
				return false;
			},
		},
		async withGmailApi(_res, callback) {
			return callback(seenThreadGmail(async () => ({ id: 'gmail-response' })));
		},
	});

	const handler = findPostHandler(app, '/^\\/api\\/threads\\/([a-z0-9]+)\\/spam$/');
	const res = createFakeResponse();

	await handler({ params: ['abc123'], body: SEEN_BODY }, res);

	assert.equal(res.sentStatus, 500);
});

test('thread spam route updates bundle membership when reporting one bundled thread', async () => {
	const app = createFakeApp();
	const bundleUpdates = [];
	let saveCalls = 0;
	registerThreadActionRoutes(app, {
		threadService: NOT_AWAITING_REPLY,
		bundles: {
			getBundleForThread(threadId) {
				assert.equal(threadId, 'abc123');
				return {
					bundleId: 'bundle-1',
					threadIds: ['abc123', 'def456', 'ghi789'],
				};
			},
			updateBundle(bundleId, threadIds) {
				bundleUpdates.push({ bundleId, threadIds });
			},
			deleteBundle() {
				throw new Error('should not delete bundle');
			},
			async save() {
				saveCalls += 1;
			},
		},
		lastRefresheds: {},
		logger: { error() {}, info() {}, warn() {} },
		threadRepository: {
			async deleteThread() {
				return true;
			},
		},
		async withGmailApi(_res, callback) {
			return callback(seenThreadGmail(async () => ({ id: 'gmail-response' })));
		},
	});

	const handler = findPostHandler(app, '/^\\/api\\/threads\\/([a-z0-9]+)\\/spam$/');
	const res = createFakeResponse();

	await handler({ params: ['abc123'], body: SEEN_BODY }, res);

	assert.deepEqual(bundleUpdates, [{
		bundleId: 'bundle-1',
		threadIds: ['def456', 'ghi789'],
	}]);
	assert.equal(saveCalls, 1);
	assert.equal(res.statusCode, 200);
});

function createMoveRouteHarness({ existingLabelIds = [] } = {}) {
	const app = createFakeApp();
	const gmailRequests = [];
	let deletedThreadId = null;
	registerThreadActionRoutes(app, {
		threadService: NOT_AWAITING_REPLY,
		lastRefresheds: {},
		logger: { error() {}, info() {}, warn() {} },
		threadRepository: {
			async deleteThread(threadId) {
				deletedThreadId = threadId;
				return true;
			},
		},
		async withGmailApi(_res, callback) {
			return callback(async (request) => {
				gmailRequests.push(request);
				if (request.method === undefined) {
					return { id: 'abc123', messages: [{ id: 'm1', labelIds: ['INBOX'] }, { id: 'm2', labelIds: ['INBOX', ...existingLabelIds] }] };
				}
				return { id: 'gmail-response' };
			});
		},
	});
	return {
		handler: findPostHandler(app, '/^\\/api\\/threads\\/([a-z0-9]+)\\/move$/'),
		gmailRequests,
		deletedThreadId: () => deletedThreadId,
	};
}

test('thread move route applies the label, drops INBOX and UNREAD, and deletes the cached thread', async () => {
	const { handler, gmailRequests, deletedThreadId } = createMoveRouteHarness();
	const res = createFakeResponse();

	await handler({ params: ['abc123'], body: { labelId: 'Label_2', seenMessageIds: ['m1', 'm2'] } }, res);

	const modifies = gmailRequests.filter((request) => request.method === 'POST');
	assert.deepEqual(modifies, [{
		method: 'POST',
		path: '/threads/abc123/modify',
		json: {
			removeLabelIds: ['INBOX', 'UNREAD'],
			addLabelIds: ['Label_2'],
		},
	}]);
	assert.equal(deletedThreadId(), 'abc123');
	assert.equal(res.statusCode, 200);
	assert.deepEqual(res.body, { addedLabelIds: ['Label_2'] });
});

test('thread move route reports no added label when the thread already had it', async () => {
	const { handler } = createMoveRouteHarness({ existingLabelIds: ['Label_2'] });
	const res = createFakeResponse();

	await handler({ params: ['abc123'], body: { labelId: 'Label_2', seenMessageIds: ['m1', 'm2'] } }, res);

	assert.equal(res.statusCode, 200);
	assert.deepEqual(res.body, { addedLabelIds: [] });
});

test('thread unmove route returns the thread to the inbox without the labels the move added', async () => {
	const { app, gmailRequests } = registerWithRecordingGmail({ id: 'abc123', historyId: '1', messages: [] });
	const handler = findPostHandler(app, '/^\\/api\\/threads\\/([a-z0-9]+)\\/unmove$/');
	const res = createFakeResponse();

	await handler({ params: ['abc123'], body: { addedLabelIds: ['Label_2'] } }, res);

	assert.deepEqual(gmailRequests.filter((request) => request.method === 'POST')[0], {
		method: 'POST',
		path: '/threads/abc123/modify',
		json: { addLabelIds: ['INBOX'], removeLabelIds: ['Label_2'] },
	});
	assert.equal(res.statusCode, 200);
});

test('thread unmove route rejects an invalid body without calling Gmail', async () => {
	const app = createFakeApp();
	let gmailCalled = false;
	registerThreadActionRoutes(app, {
		logger: { error() {}, info() {}, warn() {} },
		async withGmailApi() {
			gmailCalled = true;
		},
	});
	const handler = findPostHandler(app, '/^\\/api\\/threads\\/([a-z0-9]+)\\/unmove$/');

	for (const body of [{}, { addedLabelIds: 'Label_2' }, { addedLabelIds: ['INBOX'] }]) {
		const res = createFakeResponse();
		await handler({ params: ['abc123'], body }, res);
		assert.equal(res.statusCode, 400);
	}
	assert.equal(gmailCalled, false);
});

test('thread move route rejects an invalid body without calling Gmail', async () => {
	const app = createFakeApp();
	let gmailCalled = false;
	registerThreadActionRoutes(app, {
		threadService: NOT_AWAITING_REPLY,
		lastRefresheds: {},
		logger: { error() {}, info() {}, warn() {} },
		threadRepository: {
			async deleteThread() {
				throw new Error('should not delete the cached thread');
			},
		},
		async withGmailApi(_res, callback) {
			gmailCalled = true;
			return callback(seenThreadGmail(async () => ({ id: 'gmail-response' })));
		},
	});

	const handler = findPostHandler(app, '/^\\/api\\/threads\\/([a-z0-9]+)\\/move$/');
	const res = createFakeResponse();

	await handler({ params: ['abc123'], body: {} }, res);

	assert.equal(gmailCalled, false);
	assert.equal(res.statusCode, 400);
});

test('thread archive route tells clients the thread list changed once the thread is gone', async () => {
	const app = createFakeApp();
	const notifications = [];
	registerThreadActionRoutes(app, {
		threadService: NOT_AWAITING_REPLY,
		lastRefresheds: {},
		logger: { error() {}, info() {}, warn() {} },
		notifyThreadsChanged(reason) {
			notifications.push(reason);
		},
		threadRepository: {
			async deleteThread() {
				return true;
			},
		},
		async withGmailApi(_res, callback) {
			return callback(seenThreadGmail(async () => ({ id: 'gmail-response' })));
		},
	});

	const handler = findPostHandler(app, '/^\\/api\\/threads\\/([a-z0-9]+)\\/archive$/');
	await handler({ params: ['abc123'], body: SEEN_BODY }, createFakeResponse());

	assert.equal(notifications.length, 1);
});

test('thread archive route does not announce a change when the cached thread survives', async () => {
	const app = createFakeApp();
	const notifications = [];
	registerThreadActionRoutes(app, {
		threadService: NOT_AWAITING_REPLY,
		lastRefresheds: {},
		logger: { error() {}, info() {}, warn() {} },
		notifyThreadsChanged(reason) {
			notifications.push(reason);
		},
		threadRepository: {
			async deleteThread() {
				return false;
			},
		},
		async withGmailApi(_res, callback) {
			return callback(seenThreadGmail(async () => ({ id: 'gmail-response' })));
		},
	});

	const handler = findPostHandler(app, '/^\\/api\\/threads\\/([a-z0-9]+)\\/archive$/');
	await handler({ params: ['abc123'], body: SEEN_BODY }, createFakeResponse());

	assert.deepEqual(notifications, []);
});

/** Registers the routes with a Gmail fake that records requests and answers thread fetches with `gmailThread`. */
function registerWithRecordingGmail(gmailThread) {
	const app = createFakeApp();
	const gmailRequests = [];
	const savedPayloads = [];
	const notifications = [];
	registerThreadActionRoutes(app, {
		lastRefresheds: {},
		logger: { error() {}, info() {}, warn() {} },
		notifyThreadsChanged(reason) {
			notifications.push(reason);
		},
		threadRepository: {
			readDeletionCount() {
				return 0;
			},
		},
		threadService: {
			async saveThreadPayload({ threadPayload }) {
				savedPayloads.push(threadPayload);
				return { status: 200, changed: true };
			},
		},
		async withGmailApi(_res, callback) {
			return callback(async (request) => {
				gmailRequests.push(request);
				return request.method === 'POST' ? {} : gmailThread;
			});
		},
	});
	return { app, gmailRequests, savedPayloads, notifications };
}

test('thread star route stars only the latest message that is not a draft or trashed, then refreshes the thread', async () => {
	const gmailThread = {
		id: 'abc123',
		messages: [
			{ id: 'first', labelIds: ['INBOX'] },
			{ id: 'latest', labelIds: ['INBOX'] },
			{ id: 'draft', labelIds: ['DRAFT'] },
			{ id: 'trashed', labelIds: ['TRASH'] },
		],
	};
	const { app, gmailRequests, savedPayloads, notifications } = registerWithRecordingGmail(gmailThread);
	const res = createFakeResponse();

	await findPostHandler(app, '/^\\/api\\/threads\\/([a-z0-9]+)\\/star$/')({ params: ['abc123'], body: { seenMessageIds: ['first', 'latest', 'draft', 'trashed'] } }, res);

	const modifications = gmailRequests.filter((request) => request.method === 'POST');
	assert.deepEqual(modifications.map(({ path, json }) => ({ path, json })), [
		{ path: '/messages/latest/modify', json: { addLabelIds: ['STARRED'] } },
	]);
	assert.equal(savedPayloads.length, 1);
	assert.deepEqual(notifications, ['thread-refresh']);
	assert.equal(res.sentStatus, 200);
});

test('thread unstar route removes the star from every message, then refreshes the thread', async () => {
	const { app, gmailRequests, savedPayloads, notifications } = registerWithRecordingGmail({ id: 'abc123', messages: [] });
	const res = createFakeResponse();

	await findPostHandler(app, '/^\\/api\\/threads\\/([a-z0-9]+)\\/unstar$/')({ params: ['abc123'] }, res);

	const modifications = gmailRequests.filter((request) => request.method === 'POST');
	assert.deepEqual(modifications.map(({ path, json }) => ({ path, json })), [
		{ path: '/threads/abc123/modify', json: { removeLabelIds: ['STARRED'] } },
	]);
	assert.equal(savedPayloads.length, 1);
	assert.deepEqual(notifications, ['thread-refresh']);
	assert.equal(res.sentStatus, 200);
});

test('thread star route fails without changing Gmail when the thread has no message to star', async () => {
	const { app, gmailRequests } = registerWithRecordingGmail({ id: 'abc123', messages: [{ id: 'draft', labelIds: ['DRAFT'] }] });
	const res = createFakeResponse();

	await findPostHandler(app, '/^\\/api\\/threads\\/([a-z0-9]+)\\/star$/')({ params: ['abc123'], body: { seenMessageIds: ['first', 'latest', 'draft', 'trashed'] } }, res);

	assert.equal(gmailRequests.filter((request) => request.method === 'POST').length, 0);
	assert.equal(res.statusCode, 409);
	assert.equal(res.body.code, 'NOTHING_TO_STAR');
});
