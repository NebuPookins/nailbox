import test from 'node:test';
import assert from 'node:assert/strict';

import { registerServiceWorker } from '../src/frontend/service_worker_registration.js';

test('registers the worker from the root, so it covers the inbox page', async () => {
	const registered = [];

	await registerServiceWorker({ register: async (path) => { registered.push(path); } });

	assert.deepEqual(registered, ['/service-worker.js']);
});

test('carries on, with a log, when workers are unsupported or registration fails', async (t) => {
	const warn = t.mock.method(console, 'warn', () => {});
	const error = t.mock.method(console, 'error', () => {});

	await registerServiceWorker(undefined);
	await registerServiceWorker({ register: async () => { throw new Error('insecure'); } });

	assert.equal(warn.mock.callCount(), 1);
	assert.equal(error.mock.callCount(), 1);
});
