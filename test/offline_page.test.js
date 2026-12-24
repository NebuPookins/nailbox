import test from 'node:test';
import assert from 'node:assert/strict';

import { createOfflinePage, SLOW_NETWORK_MS } from '../src/frontend/offline_page.js';
import { settle } from './support/async.js';

const ORIGIN = 'https://nailbox.test';
const url = (path) => new URL(path, ORIGIN).href;
const UNHASHED = [
	'/public/favicon.png', '/public/app.webmanifest', '/public/app-icon-192.png',
	'/public/app-icon-512.png', '/public/apple-touch-icon.png',
];

function build(version) {
	const files = [`/public/assets/main-${version}.js`, `/public/assets/styles-${version}.css`, `/public/assets/icons-${version}.woff2`];
	const html = `<link href="${files[1]}"/><script src="${files[0]}"></script>`;
	return { files, html };
}

/** A server whose deployed build and behaviour can be changed. */
function fakeServer(version = 'A') {
	const state = { deployed: build(version), offline: false, pageStatus: 200, broken: new Set(), requests: [], holdPage: null };
	async function fetch(input, init) {
		const target = new URL(typeof input === 'string' ? input : input.url);
		state.requests.push({ path: target.pathname, init });
		if (state.offline) {
			throw new TypeError('Failed to fetch');
		}
		if (target.pathname === '/') {
			const { deployed, pageStatus, holdPage } = state;
			await holdPage;
			return new Response(pageStatus === 200 ? deployed.html : `status ${pageStatus}`, { status: pageStatus });
		}
		if (state.broken.has(target.pathname)) {
			return new Response('broken', { status: 500 });
		}
		if (target.pathname === '/public/assets/offline_files.json') {
			return Response.json(state.deployed.files);
		}
		return new Response(`contents of ${target.pathname}`);
	}
	return { state, fetch };
}

/** Keeps bodies as text, so each match gives a fresh response. */
function fakeCaches() {
	const entries = new Map();
	const history = [];
	const cache = {
		async match(key, options) {
			const wanted = options?.ignoreSearch ? key.split('?')[0] : key;
			const entry = entries.get(wanted);
			return entry && new Response(entry.body, { status: entry.status });
		},
		async put(key, response) {
			entries.set(key, { body: await response.text(), status: response.status });
			history.push(['put', new URL(key).pathname]);
		},
		async delete(key) {
			history.push(['delete', new URL(key).pathname]);
			return entries.delete(key);
		},
		async keys() {
			return [...entries.keys()].map((key) => ({ url: key }));
		},
	};
	return {
		history,
		open: async () => cache,
		paths: () => [...entries.keys()].map((key) => new URL(key).pathname).sort(),
		page: () => entries.get(url('/'))?.body,
	};
}

function queueLock() {
	let last = Promise.resolve();
	return (task) => {
		const run = last.then(task);
		last = run.catch(() => {});
		return run;
	};
}

function setup({ server = fakeServer(), caches = fakeCaches() } = {}) {
	const logged = [];
	const timers = [];
	const record = (...args) => logged.push(args.map(String).join(' '));
	const offlinePage = createOfflinePage({
		origin: ORIGIN,
		fetch: server.fetch,
		caches,
		delay: (ms) => new Promise((resolve) => timers.push({ ms, resolve })),
		lock: queueLock(),
		logger: { info: record, warn: record, error: record },
	});
	return { server, caches, offlinePage, logged, timers };
}

function request(path, { method = 'GET', mode = 'no-cors' } = {}) {
	const made = new Request(new URL(path, ORIGIN), { method });
	Object.defineProperty(made, 'mode', { value: mode });
	return made;
}

const navigation = () => request('/', { mode: 'navigate' });

async function visit(offlinePage) {
	const handling = offlinePage.handle(navigation());
	const response = await handling.response;
	await handling.background;
	return { status: response.status, body: await response.text() };
}

const everything = (version) => ['/', ...build(version).files, ...UNHASHED].sort();

test('installing saves the page and all its files, so it then loads offline', async () => {
	const { server, caches, offlinePage } = setup();

	await offlinePage.install();
	server.state.offline = true;

	assert.deepEqual(caches.paths(), everything('A'));
	assert.equal((await visit(offlinePage)).body, build('A').html);
});

test('a fast network answer is used, and saved for next time', async () => {
	const { server, caches, offlinePage } = setup();
	await offlinePage.install();
	server.state.deployed = build('B');

	const shown = await visit(offlinePage);

	assert.equal(shown.body, build('B').html);
	assert.equal(caches.page(), build('B').html);
	assert.deepEqual(caches.paths(), everything('B'));
});

test('a slow network with a saved page shows the saved one and still saves the late answer', async () => {
	const { server, caches, offlinePage, timers } = setup();
	await offlinePage.install();
	server.state.deployed = build('B');
	let release;
	server.state.holdPage = new Promise((resolve) => { release = resolve; });

	const handling = offlinePage.handle(navigation());
	await settle();
	assert.equal(timers[0].ms, SLOW_NETWORK_MS);
	assert.equal(SLOW_NETWORK_MS, 2000);
	timers[0].resolve();

	assert.equal(await (await handling.response).text(), build('A').html);
	release();
	await handling.background;
	assert.equal(caches.page(), build('B').html);
});

test('a slow network without a saved page is waited for', async () => {
	const { server, offlinePage, timers } = setup();
	let release;
	server.state.holdPage = new Promise((resolve) => { release = resolve; });

	const handling = offlinePage.handle(navigation());
	await settle();
	timers.forEach((timer) => timer.resolve());
	release();

	assert.equal(await (await handling.response).text(), build('A').html);
	await handling.background;
});

test('a failing network shows the saved page', async () => {
	const { server, offlinePage, logged } = setup();
	await offlinePage.install();
	server.state.offline = true;

	assert.equal((await visit(offlinePage)).body, build('A').html);
	assert.ok(logged.some((line) => line.includes('Failed to fetch')));
});

test('a failing network without a saved page fails as it would without a worker', async () => {
	const { server, offlinePage } = setup();
	server.state.offline = true;

	const handling = offlinePage.handle(navigation());

	await assert.rejects(handling.response, /Failed to fetch/);
	await handling.background;
});

test('a 5xx answer shows the saved page, and without one is passed through', async () => {
	const { server, caches, offlinePage } = setup();
	server.state.pageStatus = 503;
	assert.equal((await visit(offlinePage)).status, 503);
	assert.equal(caches.page(), undefined);

	server.state.pageStatus = 200;
	await offlinePage.install();
	server.state.pageStatus = 503;

	assert.deepEqual(await visit(offlinePage), { status: 200, body: build('A').html });
	assert.equal(caches.page(), build('A').html);
});

test('a redirect is passed through untouched and never saved', async () => {
	const redirect = { status: 0, ok: false, type: 'opaqueredirect' };
	const caches = fakeCaches();
	const { offlinePage } = setup({ server: { fetch: async () => redirect }, caches });

	await offlinePage.install();
	const handling = offlinePage.handle(navigation());

	assert.equal(await handling.response, redirect);
	await handling.background;
	assert.deepEqual(caches.paths(), []);
});

test('a redirect is passed through even when a page is saved', async () => {
	const server = fakeServer();
	const redirect = { status: 0, ok: false, type: 'opaqueredirect' };
	let redirecting = false;
	const caches = fakeCaches();
	const { offlinePage } = setup({
		server: { fetch: async (input, init) => (redirecting ? redirect : server.fetch(input, init)) },
		caches,
	});
	await offlinePage.install();
	redirecting = true;

	const handling = offlinePage.handle(navigation());

	assert.equal(await handling.response, redirect);
	await handling.background;
	assert.equal(caches.page(), build('A').html);
});

test('4xx answers are passed through and never saved', async () => {
	const { server, caches, offlinePage } = setup();
	await offlinePage.install();

	for (const status of [421, 404]) {
		server.state.pageStatus = status;
		assert.deepEqual(await visit(offlinePage), { status, body: `status ${status}` });
	}
	assert.equal(caches.page(), build('A').html);
});

test('an incomplete download keeps the old saved page and its files', async () => {
	const { server, caches, offlinePage, logged } = setup();
	await offlinePage.install();
	server.state.deployed = build('B');
	server.state.broken.add(build('B').files[2]);

	await visit(offlinePage);

	assert.equal(caches.page(), build('A').html);
	for (const path of everything('A')) {
		assert.ok(caches.paths().includes(path), path);
	}
	assert.ok(logged.some((line) => line.includes(build('B').files[2])));
});

test('a page that doesn\'t match the file list is logged and not saved', async () => {
	const { server, caches, offlinePage, logged } = setup();
	await offlinePage.install();
	server.state.deployed = { files: build('C').files, html: build('B').html };

	await visit(offlinePage);

	assert.equal(caches.page(), build('A').html);
	assert.deepEqual(caches.paths(), everything('A'));
	assert.ok(logged.some((line) => line.includes('doesn\'t match')));
});

test('old files are removed only after the new page replaces the old one', async () => {
	const { server, caches, offlinePage } = setup();
	await offlinePage.install();
	caches.history.length = 0;
	server.state.deployed = build('B');

	await visit(offlinePage);

	const switched = caches.history.findIndex(([action, path]) => action === 'put' && path === '/');
	const deletions = caches.history.flatMap(([action, path], index) => (action === 'delete' ? [{ path, index }] : []));
	assert.deepEqual(deletions.map(({ path }) => path).sort(), [...build('A').files].sort());
	assert.ok(deletions.every(({ index }) => index > switched));
});

test('an unchanged, complete page is left alone', async () => {
	const { caches, offlinePage } = setup();
	await offlinePage.install();
	caches.history.length = 0;

	await visit(offlinePage);

	assert.deepEqual(caches.history, []);
});

test('two savings at once leave the saved page with all its files', async () => {
	const { server, caches, offlinePage } = setup();
	await offlinePage.install();
	server.state.deployed = build('B');
	const first = offlinePage.handle(navigation());
	server.state.deployed = build('C');
	const second = offlinePage.handle(navigation());

	await Promise.all([first.background, second.background]);

	assert.equal(caches.page(), build('C').html);
	assert.deepEqual(caches.paths(), everything('C'));
});

test('only GETs of the inbox page and of files under /public/ on this site are intercepted', () => {
	const { offlinePage } = setup();
	const ignored = [
		...['/api/mailbox', '/auth/google/start', '/setup', '/profile', '/ws/threads', '/service-worker.js', '/?x=1']
			.map((path) => request(path, { mode: 'navigate' })),
		request('/'),
		request('/', { method: 'POST', mode: 'navigate' }),
		request('/public/favicon.png', { method: 'HEAD' }),
		new Request('https://elsewhere.test/public/favicon.png'),
	];

	for (const each of ignored) {
		assert.equal(offlinePage.handle(each), null, `${each.method} ${each.url} ${each.mode}`);
	}
});

test('built files come from the cache, whatever query string they are asked with', async () => {
	const { server, offlinePage } = setup();
	await offlinePage.install();
	server.state.offline = true;
	const font = build('A').files[2];

	const response = await offlinePage.handle(request(`${font}?e34853135f9e`)).response;

	assert.equal(await response.text(), `contents of ${font}`);
});

test('files that aren\'t cached come from the network', async () => {
	const { server, offlinePage } = setup();

	const response = await offlinePage.handle(request('/public/assets/main-Z.js')).response;

	assert.equal(await response.text(), 'contents of /public/assets/main-Z.js');
	server.state.offline = true;
	await assert.rejects(offlinePage.handle(request('/public/assets/main-Z.js')).response, /Failed to fetch/);
});

test('files without a hash in their name prefer the network and fall back to the cache', async () => {
	const { server, offlinePage } = setup();
	await offlinePage.install();
	const load = async () => (await offlinePage.handle(request('/public/app.webmanifest')).response).text();
	server.state.requests.length = 0;

	await load();
	assert.deepEqual(server.state.requests.map(({ path }) => path), ['/public/app.webmanifest']);

	server.state.offline = true;
	assert.equal(await load(), 'contents of /public/app.webmanifest');
});
