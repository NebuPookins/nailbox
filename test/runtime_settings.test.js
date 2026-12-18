import test from 'node:test';
import assert from 'node:assert/strict';

import { parseRuntimeSettings, RuntimeSettingsError } from '../src/server/settings/runtime_settings.js';

test('with nothing set, listens everywhere with the config port and allows only loopback hosts', () => {
	const settings = parseRuntimeSettings({});

	assert.equal(settings.port, undefined);
	assert.equal(settings.bindHost, undefined);
	assert.deepEqual([...settings.allowedHosts].sort(), ['127.0.0.1', '[::1]', 'localhost']);
});

test('parses port, bind host and allowed hosts', () => {
	const settings = parseRuntimeSettings({
		NAILBOX_PORT: '3001',
		NAILBOX_BIND_HOST: '127.0.0.1',
		NAILBOX_ALLOWED_HOSTS: 'Nailbox.Example.ts.net, other.example.com.',
	});

	assert.equal(settings.port, 3001);
	assert.equal(settings.bindHost, '127.0.0.1');
	assert.ok(settings.allowedHosts.has('nailbox.example.ts.net'));
	assert.ok(settings.allowedHosts.has('other.example.com'));
	assert.ok(settings.allowedHosts.has('localhost'), 'loopback stays allowed');
});

test('empty strings count as unset', () => {
	const settings = parseRuntimeSettings({ NAILBOX_PORT: '', NAILBOX_BIND_HOST: ' ', NAILBOX_ALLOWED_HOSTS: '' });

	assert.equal(settings.port, undefined);
	assert.equal(settings.bindHost, undefined);
	assert.equal(settings.allowedHosts.size, 3);
});

for (const [name, env] of [
	['a non-numeric port', { NAILBOX_PORT: 'abc' }],
	['port zero', { NAILBOX_PORT: '0' }],
	['a port above 65535', { NAILBOX_PORT: '70000' }],
	['a fractional port', { NAILBOX_PORT: '30.5' }],
	['a bind host with whitespace', { NAILBOX_BIND_HOST: '127.0.0.1 ::1' }],
	['an allowed host with a port', { NAILBOX_ALLOWED_HOSTS: 'nailbox.example.ts.net:443' }],
	['an allowed host with a scheme', { NAILBOX_ALLOWED_HOSTS: 'https://nailbox.example.ts.net' }],
	['an unparseable IPv6 allowed host', { NAILBOX_ALLOWED_HOSTS: '[:::1]' }],
	['an out-of-range IPv4 allowed host', { NAILBOX_ALLOWED_HOSTS: '999.1.1.1' }],
	['a wildcard allowed host', { NAILBOX_ALLOWED_HOSTS: '*.example.ts.net' }],
]) {
	test(`rejects ${name} naming the variable`, () => {
		const variable = Object.keys(env)[0];

		assert.throws(
			() => parseRuntimeSettings(env),
			(error) => error instanceof RuntimeSettingsError && error.message.includes(variable),
		);
	});
}
