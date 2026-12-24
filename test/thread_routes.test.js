import test from 'node:test';
import assert from 'node:assert/strict';

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { HideUntilData } from '../models/hide_until.js';
import { Thread } from '../models/thread.js';
import { mailboxView } from '../src/shared/mailbox.js';
import registerThreadRoutes from '../src/server/routes/thread_routes.js';
import { fakeRoutes } from './support/fake_routes.js';
import { createThreadRepository } from '../src/server/repositories/thread_repository.js';
import { createThreadService } from '../src/server/services/thread_service.js';

function createFakeApp() {
	const routes = [];
	return {
		get(path, handler) {
			routes.push({ method: 'GET', path, handler });
		},
		post(path, handler) {
			routes.push({ method: 'POST', path, handler });
		},
		put(path, handler) {
			routes.push({ method: 'PUT', path, handler });
		},
		delete(path, handler) {
			routes.push({ method: 'DELETE', path, handler });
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
		type() {
			return this;
		},
	};
}

function findHandler(app, method, patternText) {
	const route = app.routes.find((entry) => (
		entry.method === method &&
		entry.path instanceof RegExp &&
		String(entry.path) === patternText
	));
	assert.ok(route, `Expected route ${patternText} to be registered`);
	return route.handler;
}

test('thread delete route removes the deleted thread from its bundle', async () => {
	const app = createFakeApp();
	const bundleUpdates = [];
	let saveCalls = 0;
	registerThreadRoutes(app, {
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
		logger: { error() {}, info() {}, warn() {} },
		threadRepository: {
			async deleteThread() {
				return true;
			},
		},
	});

	const handler = findHandler(app, 'DELETE', '/^\\/api\\/threads\\/([a-z0-9]+)$/');
	const res = createFakeResponse();

	await handler({ params: ['abc123'] }, res);

	assert.deepEqual(bundleUpdates, [{
		bundleId: 'bundle-1',
		threadIds: ['def456', 'ghi789'],
	}]);
	assert.equal(saveCalls, 1);
	assert.equal(res.sentStatus, 200);
});

test('thread delete route dissolves the bundle when deleting leaves fewer than two threads', async () => {
	const app = createFakeApp();
	const deletedBundles = [];
	let saveCalls = 0;
	registerThreadRoutes(app, {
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
		logger: { error() {}, info() {}, warn() {} },
		threadRepository: {
			async deleteThread() {
				return true;
			},
		},
	});

	const handler = findHandler(app, 'DELETE', '/^\\/api\\/threads\\/([a-z0-9]+)$/');
	const res = createFakeResponse();

	await handler({ params: ['abc123'] }, res);

	assert.deepEqual(deletedBundles, ['bundle-1']);
	assert.equal(saveCalls, 1);
	assert.equal(res.sentStatus, 200);
});

test('thread delete route does not touch bundles when the deletion fails', async () => {
	const app = createFakeApp();
	registerThreadRoutes(app, {
		bundles: {
			getBundleForThread() {
				throw new Error('should not look up bundle membership');
			},
		},
		logger: { error() {}, info() {}, warn() {} },
		threadRepository: {
			async deleteThread() {
				return false;
			},
		},
	});

	const handler = findHandler(app, 'DELETE', '/^\\/api\\/threads\\/([a-z0-9]+)$/');
	const res = createFakeResponse();

	await handler({ params: ['abc123'] }, res);

	assert.equal(res.sentStatus, 500);
});

async function withMissingThreadRoutes(callback) {
	const threadsDirectory = await mkdtemp(path.join(tmpdir(), 'nailbox-threads-'));
	try {
		const threadRepository = createThreadRepository({
			threadsDirectory,
			threadModelModule: {
				Thread: class {
					constructor() {
						throw new Error('should not construct a thread for a missing file');
					}
				},
			},
		});
		const app = createFakeApp();
		registerThreadRoutes(app, {
			logger: { info() {}, error() {} },
			threadRepository,
			threadService: createThreadService({ threadRepository }),
		});
		await callback(app);
	} finally {
		await rm(threadsDirectory, { recursive: true, force: true });
	}
}

test('thread messages route responds 404 for a thread that is not cached', async () => {
	await withMissingThreadRoutes(async (app) => {
		const handler = findHandler(app, 'GET', String(/^\/api\/threads\/([a-z0-9]+)\/messages$/));
		const res = createFakeResponse();
		await handler({ params: ['abc123'] }, res);
		assert.equal(res.statusCode, 404);
	});
});

test('the messages route leaves out the unsanitized body, which the single message route still sends', async () => {
	const threadModel = new Thread({
		id: 'abc123',
		messages: [{
			id: 'def456',
			threadId: 'abc123',
			labelIds: ['INBOX'],
			snippet: '',
			internalDate: '1000',
			payload: {
				headers: [{name: 'From', value: 'Al <al@example.com>'}],
				mimeType: 'text/html',
				body: {size: 1, data: Buffer.from('<p>Hi</p><script>x()</script>').toString('base64url')},
			},
		}],
	});
	const app = createFakeApp();
	registerThreadRoutes(app, {
		logger: { info() {}, error() {} },
		threadService: createThreadService({ threadRepository: { async readThread() { return threadModel; } } }),
	});
	const listed = createFakeResponse();
	const single = createFakeResponse();

	await findHandler(app, 'GET', String(/^\/api\/threads\/([a-z0-9]+)\/messages$/))({ params: ['abc123'] }, listed);
	await findHandler(app, 'GET', String(/^\/api\/threads\/([a-z0-9]+)\/messages\/([a-z0-9]+)$/))({ params: ['abc123', 'def456'] }, single);

	assert.deepEqual(Object.keys(listed.body.messages[0].body).sort(), ['html', 'plainText']);
	assert.match(single.body.body.original, /<script>/);
});

test('single message route responds 404 for a thread that is not cached', async () => {
	await withMissingThreadRoutes(async (app) => {
		const handler = findHandler(app, 'GET', String(/^\/api\/threads\/([a-z0-9]+)\/messages\/([a-z0-9]+)$/));
		const res = createFakeResponse();
		await handler({ params: ['abc123', 'def456'] }, res);
		assert.equal(res.statusCode, 404);
	});
});

function findStringRoute(app, method, path) {
	const route = app.routes.find((entry) => entry.method === method && entry.path === path);
	assert.ok(route, `Expected route ${path} to be registered`);
	return route.handler;
}

function registerRenderModeRoutes(initialModes) {
	const app = createFakeApp();
	const config = {senderRenderModes: initialModes};
	const savedConfigs = [];
	registerThreadRoutes(app, {
		config,
		configRepository: {
			async saveConfig(savedConfig) {
				savedConfigs.push(savedConfig);
				return savedConfig;
			},
		},
		logger: { error() {}, info() {}, warn() {} },
	});
	return {app, config, savedConfigs};
}

test('GET sender render modes returns the saved modes', async () => {
	const {app} = registerRenderModeRoutes({'al@example.com': 'reader'});
	const res = createFakeResponse();

	await findStringRoute(app, 'GET', '/api/sender-render-modes')({}, res);

	assert.equal(res.statusCode, 200);
	assert.deepEqual(res.body, {'al@example.com': 'reader'});
});

test('PUT sender render modes saves the mode for the sender and responds with all modes', async () => {
	const {app, savedConfigs} = registerRenderModeRoutes({'bo@example.com': 'plain'});
	const res = createFakeResponse();

	await findStringRoute(app, 'PUT', '/api/sender-render-modes')(
		{body: {senderEmail: 'Al@Example.com', mode: 'reader'}},
		res,
	);

	const expected = {'bo@example.com': 'plain', 'al@example.com': 'reader'};
	assert.equal(res.statusCode, 200);
	assert.deepEqual(res.body, expected);
	assert.equal(savedConfigs.length, 1);
	assert.deepEqual(savedConfigs[0].senderRenderModes, expected);
});

test('PUT sender render modes rejects an invalid mode without saving', async () => {
	const {app, savedConfigs} = registerRenderModeRoutes({});
	const res = createFakeResponse();

	await findStringRoute(app, 'PUT', '/api/sender-render-modes')(
		{body: {senderEmail: 'al@example.com', mode: 'sparkly'}},
		res,
	);

	assert.equal(res.statusCode, 400);
	assert.equal(savedConfigs.length, 0);
});

function registerTrustedImageSenderRoutes(initialSenders) {
	const app = createFakeApp();
	const savedConfigs = [];
	registerThreadRoutes(app, {
		config: {trustedImageSenders: initialSenders},
		configRepository: {
			async saveConfig(savedConfig) {
				savedConfigs.push(savedConfig);
				return savedConfig;
			},
		},
		logger: { error() {}, info() {}, warn() {} },
	});
	return {app, savedConfigs};
}

test('GET trusted image senders returns the saved senders', async () => {
	const {app} = registerTrustedImageSenderRoutes(['al@example.com']);
	const res = createFakeResponse();

	await findStringRoute(app, 'GET', '/api/trusted-image-senders')({}, res);

	assert.equal(res.statusCode, 200);
	assert.deepEqual(res.body, ['al@example.com']);
});

test('PUT trusted image senders adds the sender once and saves', async () => {
	const {app, savedConfigs} = registerTrustedImageSenderRoutes(['bo@example.com']);
	const handler = findStringRoute(app, 'PUT', '/api/trusted-image-senders');
	const res = createFakeResponse();

	await handler({body: {senderEmail: 'Al@Example.com'}}, res);
	await handler({body: {senderEmail: 'al@example.com'}}, createFakeResponse());

	assert.equal(res.statusCode, 200);
	assert.deepEqual(res.body, ['bo@example.com', 'al@example.com']);
	assert.deepEqual(savedConfigs.at(-1).trustedImageSenders, ['bo@example.com', 'al@example.com']);
});

test('PUT trusted image senders rejects a missing sender without saving', async () => {
	const {app, savedConfigs} = registerTrustedImageSenderRoutes([]);
	const res = createFakeResponse();

	await findStringRoute(app, 'PUT', '/api/trusted-image-senders')({body: {senderEmail: '  '}}, res);

	assert.equal(res.statusCode, 400);
	assert.equal(savedConfigs.length, 0);
});

test('PUT trusted image senders leaves the trusted senders unchanged when saving fails', async () => {
	const app = createFakeApp();
	const config = {trustedImageSenders: ['bo@example.com']};
	registerThreadRoutes(app, {
		config,
		configRepository: {
			async saveConfig() {
				throw new Error('disk full');
			},
		},
		logger: { error() {}, info() {}, warn() {} },
	});
	const res = createFakeResponse();

	await findStringRoute(app, 'PUT', '/api/trusted-image-senders')({body: {senderEmail: 'al@example.com'}}, res);

	assert.equal(res.statusCode, 500);
	assert.deepEqual(config.trustedImageSenders, ['bo@example.com']);
});

test('message summary route summarizes one message and persists the result', async () => {
	const app = createFakeApp();
	const savedSummaries = [];
	registerThreadRoutes(app, {
		config: {anthropic: {apiKey: 'key', model: 'claude-haiku-5-5'}},
		logger: {error() {}, info() {}},
		threadService: {
			async getThreadMessage(threadId, messageId) {
				assert.equal(threadId, 'abc123');
				assert.equal(messageId, 'def456');
				return {
					status: 200,
					thread: {subject: () => 'Payment needed'},
					data: {from: [{name: 'Vendor', email: 'vendor@example.com'}], body: {plainText: 'Please pay $12 by Friday.'}},
				};
			},
		},
		summaryRepository: {
			async saveSummary(summary) {
				savedSummaries.push(summary);
				return summary;
			},
		},
		async summarizeMessage(config, input) {
			assert.equal(config.apiKey, 'key');
			assert.deepEqual(input, {
				subject: 'Payment needed', sender: 'Vendor <vendor@example.com>', body: 'Please pay $12 by Friday.',
			});
			return 'Action: Pay $12 by Friday.';
		},
	});
	const handler = findHandler(app, 'POST', '/^\\/api\\/threads\\/([a-z0-9]+)\\/messages\\/([a-z0-9]+)\\/summary$/');
	const res = createFakeResponse();

	await handler({params: ['abc123', 'def456']}, res);

	assert.equal(res.statusCode, 200);
	assert.equal(res.body.summary, 'Action: Pay $12 by Friday.');
	assert.equal(savedSummaries.length, 1);
	assert.equal(savedSummaries[0].messageId, 'def456');
});

function summary(threadId, overrides = {}) {
	return {
		type: 'thread',
		threadId,
		senders: [{ name: 'Al', email: 'al@work.com' }],
		receivers: [],
		lastUpdated: 5, lastReceived: 5,
		subject: 'Subject',
		snippet: null,
		messageIds: ['m1'],
		labelIds: ['INBOX', 'STARRED'],
		totalTimeToReadSeconds: 3,
		recentMessageReadTimeSeconds: 2,
		followUpFacts: null,
		...overrides,
	};
}

const WORK_RULES = {
	rules: [{ name: 'Work', priority: 10, sortType: 'mostRecent', conditions: [{ type: 'sender_email', value: '@work.com' }] }],
};

const BUNDLE = { bundleId: 'b1', threadIds: ['good', 'other'], createdAt: 1 };

async function getWithBrokenRecords(path) {
	const app = createFakeApp();
	const threadRepository = {
		listThreadSummaries: async () => [
			summary('good'),
			summary('other', { labelIds: ['INBOX'] }),
			// A malformed hide-until record, and a malformed summary.
			summary('badrecord'),
			summary('badsummary', { subject: null }),
		],
	};
	registerThreadRoutes(app, {
		bundles: { listBundles: () => [BUNDLE] },
		config: { emailGroupingRules: WORK_RULES },
		hideUntils: new HideUntilData({
			other: { type: 'timestamp', value: 20, hiddenOn: 10 },
			badrecord: { type: 'timestamp' },
		}),
		logger: { error() {}, info() {}, warn() {} },
		threadRepository,
		threadService: createThreadService({ threadRepository }),
	});
	const res = createFakeResponse();
	await findStringRoute(app, 'GET', path)({}, res);
	return res;
}

test('GET mailbox sends the raw facts, skipping threads it cannot process', async () => {
	const res = await getWithBrokenRecords('/api/mailbox');

	const { followUpFacts: _facts, type: _type, ...good } = summary('good');
	const { followUpFacts: _otherFacts, type: _otherType, ...other } = summary('other', { labelIds: ['INBOX'] });
	assert.equal(res.statusCode, 200);
	assert.deepEqual(JSON.parse(JSON.stringify(res.body)), {
		threads: [{ ...good, followUp: { kind: 'untracked' } }, { ...other, followUp: { kind: 'untracked' } }],
		hideUntils: { other: { type: 'timestamp', value: 20, hiddenOn: 10 } },
		bundles: [BUNDLE],
		groupingRules: WORK_RULES,
	});
});

test('the list derived from the mailbox groups the threads that can be processed', async () => {
	const res = await getWithBrokenRecords('/api/mailbox');

	const groups = mailboxView(res.body, Date.now(), 10);

	assert.deepEqual(
		groups.map((group) => [group.label, group.items.map((item) => item.bundleId ?? item.threadId)]),
		[['Starred', ['b1']], ['Work', ['b1']]],
	);
	assert.deepEqual(groups[0].items[0].memberThreads.map((member) => member.threadId), ['good', 'other']);
});

test('a failure to save a hide-until is logged with the error and the thread', async () => {
	const routes = fakeRoutes();
	const logged = [];
	registerThreadRoutes(routes.app, {
		config: {},
		logger: { error: (message) => logged.push(message), info() {} },
		hideUntils: { hideUntilIHaveTime: async () => { throw new Error('disk full'); } },
	});

	const res = await routes.call('PUT', (path) => path.includes('hideUntil'), { params: ['abc123'], body: { type: 'when-i-have-time', seenThrough: 1 } });

	assert.equal(res.statusCode, 500);
	assert.match(logged.join('\n'), /abc123[\s\S]*disk full/);
});
