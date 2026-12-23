/** Hiding records how far the user had seen, so anything newer brings the thread back. */
import test from 'node:test';
import assert from 'node:assert/strict';

import registerBundleRoutes from '../src/server/routes/bundle_routes.js';
import registerThreadRoutes from '../src/server/routes/thread_routes.js';
import { isUpdatedSince, visibilityOf } from '../src/shared/hide_until.js';
import { fakeRoutes, threadRoute } from './support/fake_routes.js';
import { inMemoryBundles, inMemoryHideUntils } from './support/in_memory_stores.js';

function hideRoutes() {
	const routes = fakeRoutes();
	const bundles = inMemoryBundles({ g: { bundleId: 'g', threadIds: ['a', 'b'], createdAt: 1 } });
	const hideUntils = inMemoryHideUntils();
	const dependencies = { bundles, hideUntils, logger: { error() {}, info() {} } };
	registerThreadRoutes(routes.app, dependencies);
	registerBundleRoutes(routes.app, dependencies);
	return {
		hideUntils,
		async put(matches, request) {
			return (await routes.call('PUT', matches, request)).statusCode;
		},
	};
}

const hideThread = (server, body) => server.put(threadRoute('hideUntil'), { params: ['a'], body });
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
	// Not said for "b", which may hold something unseen.
	assert.equal(get(server.hideUntils, 'b').type, 'none');
});

test('hiding a bundle without saying what the user had seen is rejected', async () => {
	const server = hideRoutes();

	assert.equal(await hideBundle(server, { type: 'when-i-have-time' }), 400);
	assert.equal(get(server.hideUntils, 'a').type, 'none');
});

test('a malformed seenThrough is rejected', async () => {
	const server = hideRoutes();

	assert.equal(await hideThread(server, { type: 'when-i-have-time', seenThrough: 'yesterday' }), 400);
	assert.equal(await hideBundle(server, { type: 'when-i-have-time', seenThroughByThreadId: { a: -1 } }), 400);
	assert.equal(get(server.hideUntils, 'a').type, 'none');
});
