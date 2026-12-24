/** The OAuth callback must never leave one account's token under another's address. */
import test from 'node:test';
import assert from 'node:assert/strict';

import registerAuthRoutes from '../src/server/routes/auth_routes.js';
import { quiet } from './support/async.js';

const OLD = { refreshToken: 'old-refresh', accessToken: 'old-access', accessTokenExpiresAt: '2999-01-01T00:00:00.000Z', connectedEmailAddress: 'old@example.com' };

/** Runs the callback; Google answers with these tokens, and Gmail says they are address's. */
async function callback(t, { tokens, address, state = 'plain.abc', stored = OLD, saveFails = false }) {
	quiet(t);
	const config = { googleOAuth: { clientId: 'id', clientSecret: 'secret', redirectUri: 'http://localhost/auth/google/callback', ...stored } };
	const before = structuredClone(config.googleOAuth);
	const saved = [];
	t.mock.method(globalThis, 'fetch', async (url, options) => {
		if (String(url).includes('oauth2.googleapis.com')) {
			return Response.json({ access_token: 'new-access', expires_in: 3600, ...tokens });
		}
		assert.equal(options.headers.Authorization, 'Bearer new-access');
		return address === null ? new Response('down', { status: 503 }) : Response.json({ emailAddress: address });
	});
	const routes = new Map();
	registerAuthRoutes({ get: (path, handler) => routes.set(path, handler), post: () => {} }, {
		config,
		logger: { error() {}, info() {}, warn() {} },
		saveConfig: async () => {
			if (saveFails) {
				throw new Error('disk full');
			}
			saved.push(structuredClone(config.googleOAuth));
		},
	});
	const res = {
		statusCode: 200, location: null, cookies: [],
		append(name, value) { this.cookies.push(value); },
		status(code) { this.statusCode = code; return this; },
		send() { return this; },
		redirect(location) { this.location = location; },
	};
	await routes.get('/auth/google/callback')({
		query: { code: 'c', state }, headers: { cookie: `google_oauth_state=${state}` }, secure: false, protocol: 'http', get: () => 'localhost',
	}, res);
	return { res, config, before, saved };
}

test('the old refresh token is kept when the same account signs in again', async (t) => {
	const { res, config } = await callback(t, { tokens: {}, address: 'old@example.com' });

	assert.equal(res.location, '/?googleAuth=success');
	assert.equal(config.googleOAuth.refreshToken, 'old-refresh');
	assert.equal(config.googleOAuth.accessToken, 'new-access');
});

test('another account with its own refresh token replaces the old one', async (t) => {
	const { config, saved } = await callback(t, { tokens: { refresh_token: 'new-refresh' }, address: 'new@example.com' });

	assert.equal(config.googleOAuth.refreshToken, 'new-refresh');
	assert.equal(config.googleOAuth.connectedEmailAddress, 'new@example.com');
	assert.deepEqual(saved, [config.googleOAuth]);
});

test('another account without a refresh token changes nothing, and consent is asked for', async (t) => {
	const { res, config, before, saved } = await callback(t, { tokens: {}, address: 'new@example.com' });

	assert.deepEqual(config.googleOAuth, before);
	assert.deepEqual(saved, []);
	const location = new URL(res.location);
	assert.equal(location.searchParams.get('prompt'), 'consent');
	const state = location.searchParams.get('state');
	assert.ok(res.cookies.at(-1).startsWith(`google_oauth_state=${state};`));

	// And if Google still sends none, that is an error rather than another round.
	const again = await callback(t, { tokens: {}, address: 'new@example.com', state });
	assert.equal(again.res.statusCode, 500);
	assert.equal(again.res.location, null);
	assert.deepEqual(again.config.googleOAuth, again.before);
});

for (const [name, options] of [
	['the address cannot be fetched', { address: null }],
	['the sign-in cannot be saved', { address: 'new@example.com', saveFails: true }],
]) {
	test(`when ${name}, the stored sign-in is left as it was`, async (t) => {
		const { res, config, before } = await callback(t, { tokens: { refresh_token: 'new-refresh' }, ...options });

		assert.equal(res.statusCode, 500);
		assert.deepEqual(config.googleOAuth, before);
	});
}
