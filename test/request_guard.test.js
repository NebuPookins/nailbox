import test from 'node:test';
import assert from 'node:assert/strict';

import { parseRuntimeSettings } from '../src/server/settings/runtime_settings.js';
import { decideRequest, parseHostHeader } from '../src/server/security/request_guard.js';

const allowed = new Set(['localhost', '127.0.0.1', '[::1]', 'nailbox.example.ts.net']);
const http = (method, host, origin, secFetchSite) => ({ kind: 'http', method, host, origin, secFetchSite });
const ws = (host, origin) => ({ kind: 'websocket', host, origin });
const decide = (request) => decideRequest(request, allowed);

test('allows requests to known hosts, ignoring port and case', () => {
	for (const host of ['nailbox.example.ts.net', 'NAILBOX.example.ts.net:443', 'localhost:3000', '127.0.0.1:3000', '[::1]:3000', 'nailbox.example.ts.net.']) {
		assert.equal(decide(http('GET', host, undefined)).kind, 'allow', host);
	}
});

test('rejects missing, malformed and unknown hosts with 421', () => {
	for (const host of [undefined, '', 'evil.example.com', 'evil.example.com:3000', 'nailbox.example.ts.net@evil.com', 'nailbox.example.ts.net/x', 'a b', '[::2]', '192.168.1.5']) {
		const decision = decide(http('GET', host, undefined));
		assert.equal(decision.kind, 'reject', String(host));
		assert.equal(decision.status, 421, String(host));
	}
});

test('an unknown host hint names NAILBOX_ALLOWED_HOSTS', () => {
	const decision = decide(http('GET', 'evil.example.com', undefined));

	assert.match(decision.hint, /NAILBOX_ALLOWED_HOSTS/);
});

test('allows state-changing requests with no Origin (non-browser clients)', () => {
	assert.equal(decide(http('POST', 'nailbox.example.ts.net', undefined)).kind, 'allow');
});

test('allows same-origin state-changing requests, whatever the scheme and default ports', () => {
	const cases = [
		['nailbox.example.ts.net', 'https://nailbox.example.ts.net'],
		['nailbox.example.ts.net', 'https://nailbox.example.ts.net:443'],
		['nailbox.example.ts.net:443', 'https://nailbox.example.ts.net'],
		['localhost:3000', 'http://localhost:3000'],
		['localhost', 'http://localhost'],
		['localhost:80', 'http://localhost'],
		['LOCALHOST:3000', 'http://localhost:3000'],
	];
	for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
		for (const [host, origin] of cases) {
			assert.equal(decide(http(method, host, origin)).kind, 'allow', `${method} ${host} ${origin}`);
		}
	}
});

test('rejects cross-origin state-changing requests with 403', () => {
	const cases = [
		['nailbox.example.ts.net', 'https://evil.example.com'],
		['localhost:3000', 'http://localhost:3001'],
		['localhost:3000', 'http://localhost'],
		['localhost', 'http://localhost:3000'],
		['nailbox.example.ts.net', 'http://nailbox.example.ts.net:8443'],
		['nailbox.example.ts.net', 'https://nailbox.example.ts.net.evil.com'],
		['nailbox.example.ts.net', 'null'],
		['nailbox.example.ts.net', 'not a url'],
		['nailbox.example.ts.net', 'file:///x'],
	];
	for (const [host, origin] of cases) {
		const decision = decide(http('POST', host, origin));
		assert.equal(decision.kind, 'reject', `${host} ${origin}`);
		assert.equal(decision.status, 403, `${host} ${origin}`);
	}
});

test('does not check Origin on safe methods', () => {
	for (const method of ['GET', 'HEAD', 'OPTIONS']) {
		assert.equal(decide(http(method, 'nailbox.example.ts.net', 'https://evil.example.com')).kind, 'allow', method);
	}
});

test('rejects writes whose Sec-Fetch-Site is not same-origin or none, even with no Origin or a matching one', () => {
	const host = 'nailbox.example.ts.net';
	// 'same-site' is rejected too: it covers other ports on localhost.
	for (const site of ['cross-site', 'same-site']) {
		for (const origin of [undefined, `https://${host}`, 'https://evil.example.com']) {
			const decision = decide(http('POST', host, origin, site));
			assert.equal(decision.kind, 'reject', `${site} ${origin}`);
			assert.equal(decision.status, 403, `${site} ${origin}`);
			assert.match(decision.reason, new RegExp(site));
		}
	}
});

test('allows writes whose Sec-Fetch-Site is same-origin or none', () => {
	const host = 'nailbox.example.ts.net';
	for (const site of ['same-origin', 'none']) {
		assert.equal(decide(http('POST', host, undefined, site)).kind, 'allow', site);
		assert.equal(decide(http('DELETE', host, `https://${host}`, site)).kind, 'allow', site);
	}
});

test('Sec-Fetch-Site: same-origin does not excuse a mismatching Origin', () => {
	const decision = decide(http('POST', 'nailbox.example.ts.net', 'https://evil.example.com', 'same-origin'));

	assert.equal(decision.kind, 'reject');
	assert.equal(decision.status, 403);
});

test('does not check Sec-Fetch-Site on safe methods', () => {
	for (const method of ['GET', 'HEAD', 'OPTIONS']) {
		assert.equal(decide(http(method, 'nailbox.example.ts.net', 'https://evil.example.com', 'cross-site')).kind, 'allow', method);
	}
});

test('the Host check applies to safe methods too', () => {
	assert.equal(decide(http('GET', 'evil.example.com', undefined)).status, 421);
	assert.equal(decide(http('OPTIONS', undefined, undefined)).status, 421);
});

test('WebSocket upgrades get the Host check and the Origin check', () => {
	assert.equal(decide(ws('nailbox.example.ts.net', undefined)).kind, 'allow');
	assert.equal(decide(ws('nailbox.example.ts.net', 'https://nailbox.example.ts.net')).kind, 'allow');
	assert.equal(decide(ws('nailbox.example.ts.net', 'https://evil.example.com')).status, 403);
	assert.equal(decide(ws('nailbox.example.ts.net', 'null')).status, 403);
	assert.equal(decide(ws('evil.example.com', undefined)).status, 421);
});

test('parseHostHeader splits hostname and port', () => {
	assert.deepEqual(parseHostHeader('Example.com:8080'), { hostname: 'example.com', port: '8080' });
	assert.deepEqual(parseHostHeader('[::1]:3000'), { hostname: '[::1]', port: '3000' });
	assert.equal(parseHostHeader('a@b'), undefined);
	assert.equal(parseHostHeader(undefined), undefined);
});

test('an Origin/Host mismatch hint tells proxy users to preserve the Host header', () => {
	const decision = decide(http('POST', 'nailbox.example.ts.net', 'https://other.example.com', 'same-origin'));

	assert.equal(decision.kind, 'reject');
	assert.equal(decision.status, 403);
	assert.match(decision.hint, /proxy/i);
	assert.match(decision.hint, /Host/);
});

test('a long-form IPv6 allowed host matches Host headers in long or short form', () => {
	const settings = parseRuntimeSettings({ NAILBOX_ALLOWED_HOSTS: '[2001:DB8:0:0::1]' });

	for (const host of ['[2001:db8:0:0::1]', '[2001:db8::1]', '[2001:db8::1]:3000']) {
		assert.equal(decideRequest(http('GET', host, undefined), settings.allowedHosts).kind, 'allow', host);
	}
});
