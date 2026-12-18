import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import express from 'express';

import { createRequestGuardMiddleware, guardUpgrade } from '../src/server/security/request_guard.js';
import { createThreadUpdatesNotifier } from '../src/server/services/thread_updates_notifier.js';
import registerAuthRoutes from '../src/server/routes/auth_routes.js';

const ALLOWED = 'nailbox.example.ts.net';
const settings = { allowedHosts: new Set(['localhost', '127.0.0.1', '[::1]', ALLOWED]) };

async function startServer(t, { configureApp = () => {} } = {}) {
	const warnings = [];
	const logger = { warn: (message) => warnings.push(message), info() {}, error() {}, debug() {} };
	const app = express();
	configureApp(app, logger);
	app.use(createRequestGuardMiddleware(settings, logger));
	// Body parsing comes after the guard, as in main.mts.
	app.use(express.json());
	app.use(express.urlencoded({ extended: true }));
	app.use(express.static(new URL('./fixtures_static', import.meta.url).pathname));
	app.get('/hello', (req, res) => res.send('hello'));
	app.post('/echo', (req, res) => res.status(200).send({ received: req.body }));
	const notifier = createThreadUpdatesNotifier({ logger });
	const server = http.createServer(app);
	server.on('upgrade', (request, socket) => {
		if (!guardUpgrade(request, socket, settings, logger)) {
			return;
		}
		if (!notifier.handleUpgrade(request, socket)) {
			socket.destroy();
		}
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	return { port: server.address().port, warnings };
}

function request(port, { method = 'GET', path = '/hello', headers = {}, body } = {}) {
	return new Promise((resolve, reject) => {
		const req = http.request({ host: '127.0.0.1', port, method, path, headers, setHost: false }, (res) => {
			const chunks = [];
			res.on('data', (chunk) => chunks.push(chunk));
			res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
		});
		req.on('error', reject);
		req.end(body);
	});
}

function upgrade(port, headers) {
	return new Promise((resolve, reject) => {
		const req = http.request({
			host: '127.0.0.1', port, path: '/ws/threads', setHost: false,
			headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers },
		});
		req.on('upgrade', (res, socket) => {
			socket.destroy();
			resolve({ status: res.statusCode });
		});
		req.on('response', (res) => {
			res.resume();
			res.on('end', () => resolve({ status: res.statusCode }));
		});
		req.on('error', reject);
		req.end();
	});
}

test('serves requests for an allowed host', async (t) => {
	const { port } = await startServer(t);

	const response = await request(port, { headers: { Host: ALLOWED } });

	assert.equal(response.status, 200);
	assert.equal(response.body, 'hello');
});

test('answers 421 for an unknown host and logs the request, host and hint', async (t) => {
	const { port, warnings } = await startServer(t);

	const response = await request(port, { path: '/hello?x=1', headers: { Host: 'evil.example.com' } });

	assert.equal(response.status, 421);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /GET/);
	assert.match(warnings[0], /\/hello\?x=1/);
	assert.match(warnings[0], /evil\.example\.com/);
	assert.match(warnings[0], /NAILBOX_ALLOWED_HOSTS/);
});

test('ignores X-Forwarded-Host when checking the host', async (t) => {
	const { port } = await startServer(t);

	const response = await request(port, { headers: { Host: 'evil.example.com', 'X-Forwarded-Host': ALLOWED } });

	assert.equal(response.status, 421);
});

test('the host check runs before static files', async (t) => {
	const { port } = await startServer(t);

	const response = await request(port, { path: '/anything.txt', headers: { Host: 'evil.example.com' } });

	assert.equal(response.status, 421);
});

test('rejects a cross-origin POST with 403 and a logged warning, and the handler never runs', async (t) => {
	const { port, warnings } = await startServer(t);

	const response = await request(port, {
		method: 'POST', path: '/echo', body: '{"a":1}',
		headers: { Host: ALLOWED, Origin: 'https://evil.example.com', 'Content-Type': 'application/json' },
	});

	assert.equal(response.status, 403);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /evil\.example\.com/);
});

test('lets same-origin and Origin-less POSTs through', async (t) => {
	const { port } = await startServer(t);
	const headers = { Host: ALLOWED, 'Content-Type': 'application/json' };

	const sameOrigin = await request(port, { method: 'POST', path: '/echo', body: '{"a":1}', headers: { ...headers, Origin: `https://${ALLOWED}` } });
	const noOrigin = await request(port, { method: 'POST', path: '/echo', body: '{"a":1}', headers });

	assert.equal(sameOrigin.status, 200);
	assert.deepEqual(JSON.parse(sameOrigin.body), { received: { a: 1 } });
	assert.equal(noOrigin.status, 200);
});

test('rejects a cross-site form POST before the handler or body parser runs', async (t) => {
	const { port, warnings } = await startServer(t);

	const response = await request(port, {
		method: 'POST', path: '/echo', body: 'threadId=abc&raw=xyz',
		headers: { Host: ALLOWED, Origin: 'https://evil.example.com', 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/x-www-form-urlencoded' },
	});

	assert.equal(response.status, 403);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /cross-site/);
});

test('rejects Sec-Fetch-Site: cross-site on a POST with no Origin', async (t) => {
	const { port } = await startServer(t);

	const response = await request(port, { method: 'POST', path: '/echo', body: '{}', headers: { Host: ALLOWED, 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' } });

	assert.equal(response.status, 403);
});

test('lets a same-origin form POST through', async (t) => {
	const { port } = await startServer(t);

	const response = await request(port, {
		method: 'POST', path: '/echo', body: 'threadId=abc&raw=xyz',
		headers: { Host: ALLOWED, Origin: `https://${ALLOWED}`, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/x-www-form-urlencoded' },
	});

	assert.equal(response.status, 200);
	assert.deepEqual(JSON.parse(response.body), { received: { threadId: 'abc', raw: 'xyz' } });
});

test('a cross-site GET is not blocked', async (t) => {
	const { port } = await startServer(t);

	const response = await request(port, { headers: { Host: ALLOWED, Origin: 'https://evil.example.com', 'Sec-Fetch-Site': 'cross-site' } });

	assert.equal(response.status, 200);
});

test('WebSocket upgrade: same-origin and Origin-less get 101', async (t) => {
	const { port } = await startServer(t);

	assert.equal((await upgrade(port, { Host: ALLOWED, Origin: `https://${ALLOWED}` })).status, 101);
	assert.equal((await upgrade(port, { Host: ALLOWED })).status, 101);
});

test('WebSocket upgrade: cross-origin gets 403 and a bad Host gets 421, both logged', async (t) => {
	const { port, warnings } = await startServer(t);

	const crossOrigin = await upgrade(port, { Host: ALLOWED, Origin: 'https://evil.example.com' });
	const badHost = await upgrade(port, { Host: 'evil.example.com' });

	assert.equal(crossOrigin.status, 403);
	assert.equal(badHost.status, 421);
	assert.equal(warnings.length, 2);
});

test('OAuth state cookie is Secure when the proxy says the request was https, and not otherwise', async (t) => {
	const config = { googleOAuth: { clientId: 'id', clientSecret: 'secret', redirectUri: 'https://x.example/auth/google/callback' } };
	const { port } = await startServer(t, {
		configureApp(app, logger) {
			app.set('trust proxy', 'loopback');
			registerAuthRoutes(app, { config, logger, saveConfig: async () => {} });
		},
	});

	const viaHttps = await request(port, { path: '/auth/google/start', headers: { Host: ALLOWED, 'X-Forwarded-Proto': 'https' } });
	const viaHttp = await request(port, { path: '/auth/google/start', headers: { Host: 'localhost' } });
	const cleared = await request(port, { path: '/auth/google/callback?state=x', headers: { Host: ALLOWED, 'X-Forwarded-Proto': 'https' } });

	assert.match(String(viaHttps.headers['set-cookie']), /Secure/);
	assert.doesNotMatch(String(viaHttp.headers['set-cookie']), /Secure/);
	assert.match(String(cleared.headers['set-cookie']), /Max-Age=0.*Secure/);
});

test('a rejected WebSocket upgrade is answered in full and the connection is closed even if the client never closes', async (t) => {
	const connections = new Set();
	const logger = { warn() {}, info() {}, error() {}, debug() {} };
	const server = http.createServer();
	server.on('connection', (connection) => connections.add(connection));
	server.on('upgrade', (req, socket) => { guardUpgrade(req, socket, settings, logger); });
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const client = net.connect({ port: server.address().port, host: '127.0.0.1', allowHalfOpen: true });
	t.after(() => {
		client.destroy();
		connections.forEach((connection) => connection.destroy());
		server.close();
	});

	const received = [];
	client.on('data', (chunk) => received.push(chunk));
	client.on('error', () => {});
	client.write('GET /ws/threads HTTP/1.1\r\nHost: evil.example.com\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n'
		+ 'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');

	const waitUntil = async (condition) => {
		const deadline = Date.now() + 3000;
		while (Date.now() < deadline && !(await condition())) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	};
	await waitUntil(() => Buffer.concat(received).toString().includes('\r\n\r\n'));
	await waitUntil(async () => (await serverConnectionCount(server)) === 0);

	assert.equal(await serverConnectionCount(server), 0, 'server connection is fully closed');
	assert.match(Buffer.concat(received).toString(), /^HTTP\/1\.1 421 Misdirected Request\r\n[\s\S]*\r\n\r\n$/);
});

function serverConnectionCount(server) {
	return new Promise((resolve, reject) => server.getConnections((error, count) => (error ? reject(error) : resolve(count))));
}
