import test from 'node:test';
import assert from 'node:assert/strict';

import { BundleData } from '../models/bundle.js';
import registerBundleRoutes from '../src/server/routes/bundle_routes.js';

function createFakeApp() {
	const routes = [];
	const app = {routes};
	for (const method of ['get', 'post', 'put', 'delete']) {
		app[method] = (path, handler) => routes.push({method: method.toUpperCase(), path, handler});
	}
	return app;
}

function createFakeResponse() {
	return {
		body: undefined,
		statusCode: null,
		send(payload) {
			this.body = payload;
			return this;
		},
		sendStatus(statusCode) {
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

function findHandler(app, method, path) {
	const route = app.routes.find((entry) => entry.method === method && entry.path === path);
	assert.ok(route, `Expected ${method} ${path} to be registered`);
	return route.handler;
}

function createDependencies() {
	return {
		bundles: {
			createBundle() {
				throw new Error('should not create a bundle');
			},
			getBundle() {
				return {bundleId: 'bundle-1', threadIds: ['one', 'two']};
			},
			getBundleForThread() {
				return null;
			},
			updateBundle() {
				throw new Error('should not update a bundle');
			},
		},
		logger: {error() {}, info() {}},
	};
}

test('create bundle rejects duplicate thread IDs', async () => {
	const app = createFakeApp();
	registerBundleRoutes(app, createDependencies());
	const res = createFakeResponse();

	await findHandler(app, 'POST', '/api/bundles')({body: {threadIds: ['one', 'one']}}, res);

	assert.equal(res.statusCode, 400);
	assert.deepEqual(res.body, {humanErrorMessage: 'threadIds must not contain duplicates.'});
});

test('update bundle rejects duplicate thread IDs', async () => {
	const app = createFakeApp();
	registerBundleRoutes(app, createDependencies());
	const res = createFakeResponse();

	await findHandler(app, 'PUT', '/api/bundles/:bundleId')({
		params: {bundleId: 'bundle-1'},
		body: {threadIds: ['one', 'one']},
	}, res);

	assert.equal(res.statusCode, 400);
	assert.deepEqual(res.body, {humanErrorMessage: 'threadIds must not contain duplicates.'});
});

test('Archive all only archives the bundle members in the inbox', async () => {
	const app = createFakeApp();
	const modifiedPaths = [];
	const deletedThreadIds = [];
	const bundleData = {bundleId: 'bundle-1', threadIds: ['one', 'two', 'three']};
	registerBundleRoutes(app, {
		bundles: {
			getBundle: () => bundleData,
			getBundleForThread: (threadId) => (bundleData.threadIds.includes(threadId) ? bundleData : null),
			updateBundle: (_bundleId, threadIds) => { bundleData.threadIds = threadIds; },
			deleteBundle: () => { bundleData.threadIds = []; },
			save: async () => {},
		},
		logger: {error() {}, info() {}},
		threadRepository: {
			// "two" is only listed because it is awaiting a reply.
			readSummary: async (threadId) => ({labelIds: threadId === 'two' ? ['SENT'] : ['INBOX']}),
			deleteThread: async (threadId) => { deletedThreadIds.push(threadId); return true; },
		},
		threadService: {isThreadAwaitingReply: async () => false},
		async withGmailApi(_res, callback) {
			return callback(async ({method, path}) => {
				if (method === undefined) {
					return {messages: [{id: 'm1', labelIds: ['INBOX']}]};
				}
				modifiedPaths.push(path);
				return {};
			});
		},
	});
	const res = createFakeResponse();

	await findHandler(app, 'POST', '/api/bundles/:bundleId/archive')({params: {bundleId: 'bundle-1'}, body: {seenMessageIdsByThreadId: {one: ['m1'], three: ['m1']}}}, res);

	assert.equal(res.statusCode, 200);
	assert.deepEqual(modifiedPaths.sort(), ['/threads/one/modify', '/threads/three/modify']);
	assert.deepEqual(deletedThreadIds.sort(), ['one', 'three']);
});

/** The routes over real bundle data that is never written to disk. */
function bundleApp() {
	const app = createFakeApp();
	const bundles = new BundleData({});
	bundles.save = async () => {};
	const evicted = new Set();
	const threadRepository = {readSummary: async (threadId) => (evicted.has(threadId) ? undefined : {labelIds: ['INBOX']})};
	registerBundleRoutes(app, {bundles, threadRepository, logger: {error() {}, info() {}}});
	return {
		bundles,
		/** Threads that are no longer cached. */
		evicted,
		async update(bundleId, body) {
			const res = createFakeResponse();
			await findHandler(app, 'PUT', '/api/bundles/:bundleId')({params: {bundleId}, body}, res);
			return res;
		},
		async create(body) {
			const res = createFakeResponse();
			await findHandler(app, 'POST', '/api/bundles')({body}, res);
			return res;
		},
	};
}

const BUNDLE_ID = 'bnd_0123456789abcdef';

test('create bundle uses the bundleId it is given', async () => {
	const app = bundleApp();

	const res = await app.create({bundleId: BUNDLE_ID, threadIds: ['one', 'two']});

	assert.equal(res.statusCode, 201);
	assert.deepEqual(res.body, {bundleId: BUNDLE_ID});
	assert.deepEqual(app.bundles.getBundle(BUNDLE_ID).threadIds, ['one', 'two']);
});

test('create bundle generates a bundleId when not given one', async () => {
	const app = bundleApp();

	const res = await app.create({threadIds: ['one', 'two']});

	assert.equal(res.statusCode, 201);
	assert.match(res.body.bundleId, /^bnd_[0-9a-f]{16}$/);
	assert.ok(app.bundles.getBundle(res.body.bundleId));
});

test('repeating a create bundle request succeeds without creating a second bundle', async () => {
	const app = bundleApp();
	await app.create({bundleId: BUNDLE_ID, threadIds: ['one', 'two']});

	const res = await app.create({bundleId: BUNDLE_ID, threadIds: ['two', 'one']});

	assert.equal(res.statusCode, 200);
	assert.deepEqual(res.body, {bundleId: BUNDLE_ID});
	assert.equal(app.bundles.listBundles().length, 1);
});

test('create bundle refuses an id already used for other threads', async () => {
	for (const threadIds of [['one', 'three'], ['one', 'two', 'three'], ['three', 'four']]) {
		const app = bundleApp();
		await app.create({bundleId: BUNDLE_ID, threadIds: ['one', 'two']});

		const res = await app.create({bundleId: BUNDLE_ID, threadIds});

		assert.equal(res.statusCode, 409);
		assert.deepEqual(app.bundles.getBundle(BUNDLE_ID).threadIds, ['one', 'two']);
		assert.equal(app.bundles.listBundles().length, 1);
	}
});

test('create bundle rejects a malformed bundleId', async () => {
	const malformed = ['', 'bnd_', 'bnd_0123456789abcde', 'bnd_0123456789abcdef0', 'bnd_0123456789ABCDEF', 'xbnd_0123456789abcdef', '__proto__', 7, null, [BUNDLE_ID]];
	for (const bundleId of malformed) {
		const app = bundleApp();

		const res = await app.create({bundleId, threadIds: ['one', 'two']});

		assert.equal(res.statusCode, 400, JSON.stringify(bundleId));
		assert.deepEqual(app.bundles.listBundles(), []);
	}
});

/** Archive all or Label all of two threads, of which "two" is already out of the inbox. */
async function removeWithOneAlreadyOut(path, body) {
	const app = createFakeApp();
	const modified = [];
	const bundles = new BundleData({});
	bundles.save = async () => {};
	registerBundleRoutes(app, {
		bundles,
		logger: {error() {}, info() {}},
		threadRepository: {readSummary: async () => undefined, deleteThread: async () => true},
		threadService: {isThreadAwaitingReply: async () => false},
		async withGmailApi(_res, callback) {
			return callback(async ({method, path: requested, json}) => {
				if (method === undefined) {
					return {messages: [{id: 'm1', labelIds: requested.includes('two') ? ['SENT'] : ['INBOX']}]};
				}
				modified.push([requested, json]);
				return {};
			});
		},
	});
	const res = createFakeResponse();
	await findHandler(app, 'POST', path)({params: {bundleId: 'g'}, body: {...body, seenMessageIdsByThreadId: {one: ['m1'], two: ['m1']}}}, res);
	return {res, modified};
}

test('Label all labels a thread that has already left the inbox, and says it had', async () => {
	const {res, modified} = await removeWithOneAlreadyOut('/api/bundles/:bundleId/label', {labelId: 'Label_1'});

	assert.deepEqual(modified.map(([path]) => path).toSorted(), ['/threads/one/modify', '/threads/two/modify']);
	assert.ok(modified.every(([, json]) => json.addLabelIds.includes('Label_1')));
	assert.deepEqual(res.body.threadIds, ['one', 'two']);
	assert.deepEqual(res.body.alreadyOutThreadIds, ['two']);
});

test('Archive all says which threads had already left the inbox', async () => {
	const {res, modified} = await removeWithOneAlreadyOut('/api/bundles/:bundleId/archive', {});

	assert.deepEqual(modified.map(([path]) => path), ['/threads/one/modify']);
	assert.deepEqual(res.body.threadIds, ['one', 'two']);
	assert.deepEqual(res.body.alreadyOutThreadIds, ['two']);
});

test('create bundle leaves out threads that are no longer cached, also when repeated', async () => {
	const app = bundleApp();
	app.evicted.add('two');
	const body = {bundleId: BUNDLE_ID, threadIds: ['one', 'two', 'three']};

	const first = await app.create(body);
	app.evicted.add('three');
	const second = await app.create(body);

	assert.equal(first.statusCode, 201);
	assert.equal(second.statusCode, 200);
	assert.deepEqual(app.bundles.getBundle(BUNDLE_ID).threadIds, ['one', 'three']);
});

test('create bundle creates nothing, and succeeds, when fewer than 2 threads are still cached', async () => {
	const app = bundleApp();
	app.evicted.add('two');

	for (const res of [await app.create({bundleId: BUNDLE_ID, threadIds: ['one', 'two']}), await app.create({bundleId: BUNDLE_ID, threadIds: ['one', 'two']})]) {
		assert.equal(res.statusCode, 200);
	}

	assert.deepEqual(app.bundles.listBundles(), []);
});

test('a later edit of a bundle that was not created makes it of the threads there are', async () => {
	const app = bundleApp();
	app.evicted.add('two');
	await app.create({bundleId: BUNDLE_ID, threadIds: ['one', 'two']});

	const res = await app.update(BUNDLE_ID, {threadIds: ['one', 'two', 'three']});

	assert.equal(res.statusCode, 200);
	assert.deepEqual(app.bundles.getBundle(BUNDLE_ID).threadIds, ['one', 'three']);
});
