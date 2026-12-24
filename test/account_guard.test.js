/** Actions queued for one Gmail account must never be carried out on another. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAppApi } from '../src/frontend/api.js';
import { createAccountGuard } from '../src/server/security/account_guard.js';
import { ACCOUNT_HEADER } from '../src/shared/account_header.js';
import { fakeResponse } from './support/fake_routes.js';

const ME = 'me+tag@exämple.com';

function guarded(connected, header) {
	const logged = [];
	const guard = createAccountGuard(() => connected, { info: (message) => logged.push(message) });
	const res = fakeResponse();
	let passed = false;
	const headers = header === undefined ? {} : { [ACCOUNT_HEADER.toLowerCase()]: header };
	guard({ method: 'POST', path: '/api/threads/a/archive', get: (name) => headers[name.toLowerCase()] }, res, () => { passed = true; });
	return { passed, res, logged };
}

test('a request for the connected account, or naming none, is let through', () => {
	assert.equal(guarded(ME, encodeURIComponent(ME)).passed, true);
	assert.equal(guarded(ME, undefined).passed, true);
	assert.equal(guarded(null, undefined).passed, true);
});

test('a request for another account is refused without logging the address', () => {
	for (const connected of ['other@example.com', null]) {
		const { passed, res, logged } = guarded(connected, encodeURIComponent(ME));

		assert.equal(passed, false);
		assert.equal(res.statusCode, 409);
		assert.equal(res.body.code, 'ACCOUNT_MISMATCH');
		assert.equal(logged.join().includes('@'), false);
	}
});

test('a header that cannot be decoded is refused', () => {
	const { passed, res } = guarded(ME, '%E0%A4%A');

	assert.equal(passed, false);
	assert.equal(res.statusCode, 400);
});

/** The headers each request was made with. */
function capturedHeaders(t) {
	const requests = [];
	t.mock.method(globalThis, 'fetch', async (url, options) => {
		requests.push(options.headers);
		return new Response(null, { status: 204 });
	});
	return requests;
}

const CONNECTION = { isOffline: () => false, report: () => {} };

test('an action says which account it is meant for, and other requests do not', async (t) => {
	const requests = capturedHeaders(t);

	await createAppApi(CONNECTION, ME).archiveThread('a', ['m']);
	await createAppApi(CONNECTION, null).archiveThread('a', ['m']);
	await createAppApi(CONNECTION).refreshThread('a');

	assert.deepEqual(requests.map((headers) => headers[ACCOUNT_HEADER]), [encodeURIComponent(ME), undefined, undefined]);
});
