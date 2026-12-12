import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';

import express from 'express';

import {isCrossSiteWrite, rejectCrossSiteWrites} from '../src/server/services/same_origin_guard.js';

const HOST = 'localhost:3000';

function provenance(overrides) {
	return {method: 'POST', secFetchSite: undefined, origin: undefined, host: HOST, ...overrides};
}

test('isCrossSiteWrite allows reads from anywhere', () => {
	for (const method of ['GET', 'HEAD', 'OPTIONS']) {
		assert.equal(isCrossSiteWrite(provenance({method, secFetchSite: 'cross-site', origin: 'https://evil.example'})), false);
	}
});

test('isCrossSiteWrite trusts Sec-Fetch-Site when the browser sends it', () => {
	assert.equal(isCrossSiteWrite(provenance({secFetchSite: 'same-origin'})), false);
	assert.equal(isCrossSiteWrite(provenance({secFetchSite: 'none'})), false);
	assert.equal(isCrossSiteWrite(provenance({secFetchSite: 'cross-site'})), true);
	// Another port on localhost is same-site but not ours.
	assert.equal(isCrossSiteWrite(provenance({secFetchSite: 'same-site', origin: 'http://localhost:8080'})), true);
});

test('isCrossSiteWrite falls back to comparing Origin with Host', () => {
	assert.equal(isCrossSiteWrite(provenance({origin: `http://${HOST}`})), false);
	assert.equal(isCrossSiteWrite(provenance({origin: 'https://evil.example'})), true);
	assert.equal(isCrossSiteWrite(provenance({origin: 'http://localhost:8080'})), true);
	// Opaque origins, e.g. sandboxed iframes.
	assert.equal(isCrossSiteWrite(provenance({origin: 'null'})), true);
	assert.equal(isCrossSiteWrite(provenance({origin: `http://${HOST}`, host: undefined})), true);
});

test('isCrossSiteWrite allows writes from non-browser clients', () => {
	assert.equal(isCrossSiteWrite(provenance({})), false);
	assert.equal(isCrossSiteWrite(provenance({method: 'DELETE'})), false);
});

async function withGuardedServer(callback) {
	const app = express();
	app.use(rejectCrossSiteWrites({warn() {}}));
	app.use(express.urlencoded({extended: true}));
	const received = [];
	app.post('/api/threads/messages/send', (req, res) => {
		received.push(req.body);
		res.sendStatus(200);
	});
	const server = app.listen(0, '127.0.0.1');
	await once(server, 'listening');
	try {
		await callback(`http://127.0.0.1:${server.address().port}`, received);
	} finally {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	}
}

function postForm(baseUrl, headers) {
	return fetch(`${baseUrl}/api/threads/messages/send`, {
		method: 'POST',
		headers: {'Content-Type': 'application/x-www-form-urlencoded', ...headers},
		body: 'threadId=abc&raw=xyz',
	});
}

test('rejectCrossSiteWrites refuses a form another site posts, without running the route', async () => {
	await withGuardedServer(async (baseUrl, received) => {
		const response = await postForm(baseUrl, {Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site'});
		assert.equal(response.status, 403);
		assert.deepEqual(received, []);
	});
});

test('rejectCrossSiteWrites lets the app\'s own pages post', async () => {
	await withGuardedServer(async (baseUrl, received) => {
		const response = await postForm(baseUrl, {Origin: baseUrl, 'Sec-Fetch-Site': 'same-origin'});
		assert.equal(response.status, 200);
		assert.deepEqual(received, [{threadId: 'abc', raw: 'xyz'}]);
	});
});
