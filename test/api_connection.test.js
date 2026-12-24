import test from 'node:test';
import assert from 'node:assert/strict';

import { AUTH_STATUS_TIME_LIMIT_MS, createAppApi, createGroupingRulesApi, isUnreachable } from '../src/frontend/api.js';
import { OfflineError } from '../src/frontend/connection.js';
import { isRetryableError } from '../src/frontend/retry.js';

function setup(t, fetch, { offline = false } = {}) {
	t.mock.method(console, 'error', () => {});
	t.mock.method(console, 'warn', () => {});
	const sent = [];
	t.mock.method(globalThis, 'fetch', async (url, options) => {
		sent.push(url);
		return fetch(url, options);
	});
	const reports = [];
	const connection = { isOffline: () => offline, report: (outcome) => reports.push(outcome) };
	return { api: createAppApi(connection), connection, reports, sent };
}

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const text = (status, body) => new Response(body, { status, headers: { 'content-type': 'text/html' } });

for (const { name, respond, expected } of [
	{ name: 'success', respond: () => json(200, []), expected: 'reachable' },
	{ name: 'refusal', respond: () => json(409, { humanErrorMessage: 'no' }), expected: 'reachable' },
	{ name: 'server error', respond: () => text(500, 'broke'), expected: 'reachable' },
	{ name: 'Nailbox error with a message, as 503', respond: () => json(503, { humanErrorMessage: 'Email summaries are unavailable.' }), expected: 'reachable' },
	{ name: 'Nailbox error with a code, as 503', respond: () => json(503, { code: 'GOOGLE_AUTH_MISCONFIGURED' }), expected: 'reachable' },
	{ name: 'proxy 502', respond: () => text(502, 'Bad gateway'), expected: 'unreachable' },
	{ name: 'proxy 503', respond: () => json(503, { message: 'no upstream' }), expected: 'unreachable' },
	{ name: 'proxy 504', respond: () => text(504, ''), expected: 'unreachable' },
	{ name: 'network failure', respond: () => { throw new TypeError('Failed to fetch'); }, expected: 'unreachable' },
]) {
	test(`a request reports ${expected} after a ${name}`, async (t) => {
		const { api, reports } = setup(t, respond);

		const result = await api.loadLabels();

		assert.deepEqual([...new Set(reports)], [expected]);
		assert.equal(!result.ok && isUnreachable(result.error), expected === 'unreachable');
	});
}

test('a request that its caller aborted says nothing', async (t) => {
	const abort = new AbortController();
	abort.abort();
	const { api, reports } = setup(t, () => { throw new DOMException('aborted', 'AbortError'); });

	const result = await api.getThreadData('a', { signal: abort.signal });

	assert.equal(result.ok, false);
	assert.deepEqual(reports, []);
});

test('the auth status is given up on as unreachable after its time limit', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { api, reports } = setup(t, (url, { signal }) => new Promise((resolve, reject) => {
		signal.addEventListener('abort', () => reject(signal.reason));
	}));

	const pending = api.loadAuthStatus();
	t.mock.timers.tick(AUTH_STATUS_TIME_LIMIT_MS);
	const result = await pending;

	assert.equal(result.ok, false);
	assert.equal(isUnreachable(result.error), true);
	assert.deepEqual(reports, ['unreachable']);
});

test('no action is sent while offline, but reading still is', async (t) => {
	const { api, connection, sent } = setup(t, () => json(200, []), { offline: true });
	const actions = [
		api.archiveThread('a', []),
		api.hideThread('a', { type: 'when-i-have-time' }, 1),
		api.archiveBundle('b', {}),
		api.deleteBundle('b'),
		api.sendMessage({ threadId: 'a', raw: 'x' }),
		api.disconnectGmail(),
		createGroupingRulesApi(connection).saveRules({ rules: [] }),
	];

	for (const result of await Promise.all(actions)) {
		assert.equal(result.ok, false);
		assert.ok(result.error instanceof OfflineError);
		assert.equal(result.error.message, "You're offline, so nothing was changed.");
		assert.equal(isRetryableError(result.error), false);
	}
	assert.deepEqual(sent, []);

	await api.loadLabels();
	assert.equal(sent.length, 1);
});
