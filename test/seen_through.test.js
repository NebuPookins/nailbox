/** Hiding records how far the user had seen, so anything newer brings the thread back. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { BundleData } from '../models/bundle.js';
import { HideUntilData } from '../models/hide_until.js';
import registerBundleRoutes from '../src/server/routes/bundle_routes.js';
import registerThreadRoutes from '../src/server/routes/thread_routes.js';
import { isUpdatedSince, visibilityOf } from '../src/shared/hide_until.js';

/** Hide-untils that are never written to disk. */
function inMemoryHideUntils(records = {}) {
	const hideUntils = new HideUntilData(records);
	hideUntils.save = async () => {};
	return hideUntils;
}

function hideRoutes() {
	const routes = [];
	const register = (path, handler) => routes.push({ path: String(path), handler });
	const app = { get() {}, post() {}, delete() {}, put: register };
	const bundles = new BundleData({ g: { bundleId: 'g', threadIds: ['a', 'b'], createdAt: 1 } });
	const hideUntils = inMemoryHideUntils();
	const dependencies = { bundles, hideUntils, logger: { error() {}, info() {} } };
	registerThreadRoutes(app, dependencies);
	registerBundleRoutes({ ...app, post() {} }, dependencies);
	return {
		hideUntils,
		async put(matches, request) {
			const res = {
				statusCode: null,
				status(code) { this.statusCode = code; return this; },
				send() { return this; },
				sendStatus(code) { this.statusCode = code; return this; },
			};
			await routes.find((route) => matches(route.path)).handler(request, res);
			return res.statusCode;
		},
	};
}

const hideThread = (server, body) => server.put((path) => path.endsWith('\\/hideUntil$/'), { params: ['a'], body });
const hideBundle = (server, body) => server.put((path) => path === '/api/bundles/:bundleId/hideUntil', { params: { bundleId: 'g' }, body });

const get = (hideUntils, threadId) => hideUntils.get({ threadId, lastUpdated: 0, lastReceived: null });
/** A thread whose newest message, from someone else, arrived at `time`. */
const received = (time) => ({ lastUpdated: time, lastReceived: time });
const LATER = Date.now() + 1_000_000;

for (const hideUntil of [{ type: 'timestamp', value: LATER }, { type: 'when-i-have-time' }]) {
	test(`a message the user hadn't seen when hiding until ${hideUntil.type} brings the thread back`, async () => {
		const server = hideRoutes();

		assert.equal(await hideThread(server, { ...hideUntil, seenThrough: 1000 }), 200);

		const recorded = get(server.hideUntils, 'a');
		// Arrived after what the user saw, though before the hide.
		assert.equal(isUpdatedSince(recorded, received(2000)), true);
		// Nothing new.
		assert.equal(isUpdatedSince(recorded, received(1000)), false);
		assert.notEqual(visibilityOf(recorded, received(2000), Date.now()), 'hidden');
	});
}

test('without seenThrough, only what arrives after the hide brings a thread back', async () => {
	const server = hideRoutes();
	const before = Date.now() - 1;

	await hideThread(server, { type: 'timestamp', value: LATER });

	const recorded = get(server.hideUntils, 'a');
	assert.equal(visibilityOf(recorded, received(before), Date.now()), 'hidden');
	assert.equal(isUpdatedSince(recorded, received(recorded.hiddenOn + 1)), true);
});

test('records from before seenThrough behave as before', () => {
	const hideUntils = inMemoryHideUntils({ old: { type: 'when-i-have-time', hiddenOn: 100 } });

	assert.equal(isUpdatedSince(get(hideUntils, 'old'), received(100)), false);
	assert.equal(isUpdatedSince(get(hideUntils, 'old'), received(101)), true);
});

test('hiding a bundle records how far the user had seen into each member', async () => {
	const server = hideRoutes();

	assert.equal(await hideBundle(server, { type: 'when-i-have-time', seenThroughByThreadId: { a: 1000 } }), 200);

	assert.equal(isUpdatedSince(get(server.hideUntils, 'a'), received(1001)), true);
	assert.equal(isUpdatedSince(get(server.hideUntils, 'a'), received(1000)), false);
	// Not said for "b", so as of the hide.
	assert.equal(isUpdatedSince(get(server.hideUntils, 'b'), received(1001)), false);
});

test('a malformed seenThrough is rejected', async () => {
	const server = hideRoutes();

	assert.equal(await hideThread(server, { type: 'when-i-have-time', seenThrough: 'yesterday' }), 400);
	assert.equal(await hideBundle(server, { type: 'when-i-have-time', seenThroughByThreadId: { a: -1 } }), 400);
	assert.equal(get(server.hideUntils, 'a').type, 'none');
});
