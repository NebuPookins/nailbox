import test from 'node:test';
import assert from 'node:assert/strict';

import { createShutdownHandler } from '../src/server/services/shutdown.js';
import { createKeyedSerializer } from '../helpers/keyed_serializer.js';

function shutdownFixture(overrides = {}) {
	const events = [];
	const exits = [];
	const dependencies = {
		logger: {
			info: (message) => events.push(['info', message]),
			warn: (message) => events.push(['warn', message]),
			error: (message) => events.push(['error', message]),
		},
		stopBackgroundWork: async () => events.push(['stop-background']),
		closeWebSockets: () => events.push(['close-websockets']),
		closeServer: async () => events.push(['close-server']),
		waitForPendingWrites: async () => events.push(['wait-writes']),
		exit: (code = 0) => { exits.push(code); },
		timeoutMs: 50,
		...overrides,
	};
	return {events, exits, shutdown: createShutdownHandler(dependencies)};
}

async function waitForExit(exits) {
	while (exits.length === 0) await new Promise((resolve) => setImmediate(resolve));
}

test('shutdown waits for a pending write before exiting', async () => {
	const write = Promise.withResolvers();
	const fixture = shutdownFixture({waitForPendingWrites: () => write.promise});

	fixture.shutdown('SIGTERM');
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(fixture.exits, []);
	write.resolve();
	await waitForExit(fixture.exits);
	assert.deepEqual(fixture.exits, [0]);
});

test('shutdown includes a write queued while the drain is already waiting', async () => {
	const queuedWrite = Promise.withResolvers();
	let drainCalls = 0;
	const fixture = shutdownFixture({waitForPendingWrites: async () => {
		drainCalls += 1;
		if (drainCalls === 1) await new Promise((resolve) => setImmediate(resolve));
		await queuedWrite.promise;
	}});

	fixture.shutdown('SIGTERM');
	await new Promise((resolve) => setImmediate(resolve));
	queuedWrite.resolve();
	await waitForExit(fixture.exits);
	assert.equal(drainCalls, 1);
	assert.deepEqual(fixture.exits, [0]);
});

test('the keyed write drain waits for tasks queued by an active task', async () => {
	const serializer = createKeyedSerializer();
	const first = Promise.withResolvers();
	const second = Promise.withResolvers();
	const firstTask = serializer('file', async () => first.promise);
	serializer('file', async () => second.promise);
	const drain = serializer.drain();

	first.resolve();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(await Promise.race([drain.then(() => true), Promise.resolve(false)]), false);
	second.resolve();
	await Promise.all([firstTask, drain]);
});

test('shutdown logs a failed write and still exits', async () => {
	const fixture = shutdownFixture({waitForPendingWrites: async () => { throw new Error('disk full'); }});

	fixture.shutdown('SIGTERM');
	await waitForExit(fixture.exits);
	assert.deepEqual(fixture.exits, [0]);
	assert.equal(fixture.events.some(([level, message]) => level === 'error' && message.includes('disk full')), true);
});

test('shutdown logs abandoned work when its grace period expires', async () => {
	const fixture = shutdownFixture({timeoutMs: 1, waitForPendingWrites: () => new Promise(() => {})});

	fixture.shutdown('SIGTERM');
	await waitForExit(fixture.exits);
	assert.deepEqual(fixture.exits, [0]);
	assert.equal(fixture.events.some(([level, message]) => level === 'warn' && message.includes('timed out')), true);
});

test('a second signal exits immediately while graceful shutdown is waiting', async () => {
	const fixture = shutdownFixture({waitForPendingWrites: () => new Promise(() => {})});

	fixture.shutdown('SIGTERM');
	fixture.shutdown('SIGINT');
	assert.deepEqual(fixture.exits, [1]);
});
