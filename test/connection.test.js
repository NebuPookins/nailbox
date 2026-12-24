import test from 'node:test';
import assert from 'node:assert/strict';

import { createConnection, MIN_RECONNECT_INTERVAL_MS, whenBackOnline } from '../src/frontend/connection.js';
import { settle } from './support/async.js';

function harness(t) {
	t.mock.method(console, 'info', () => {});
	const app = { now: 1000, probes: [] };
	const connection = createConnection({
		now: () => app.now,
		probe: () => new Promise((resolve, reject) => { app.probes.push({ resolve, reject }); }),
	});
	const seen = [];
	connection.subscribe((state, previous) => seen.push([previous.kind, state.kind]));
	return { connection, app, seen };
}

test('it starts out connecting, and follows what requests report', (t) => {
	const { connection, app, seen } = harness(t);
	assert.deepEqual(connection.state(), { kind: 'connecting' });

	connection.report('reachable');
	connection.report('reachable');
	connection.report('unreachable');
	app.now = 2000;
	connection.report('unreachable');

	assert.deepEqual(connection.state(), { kind: 'offline', since: 1000 });
	assert.equal(connection.isOffline(), true);
	connection.report('reachable');
	assert.deepEqual(seen, [['connecting', 'online'], ['online', 'offline'], ['offline', 'online']]);
});

test('going offline probes once, and a failing probe does not set off another', async (t) => {
	const { connection, app } = harness(t);

	connection.report('unreachable');
	connection.report('unreachable');
	app.probes[0].resolve();
	await settle();

	assert.equal(app.probes.length, 1);
});

test('probes do not overlap, and one that rejects is logged', async (t) => {
	const error = t.mock.method(console, 'error', () => {});
	const { connection, app } = harness(t);

	const first = connection.probe();
	const second = connection.probe();
	assert.equal(app.probes.length, 1);
	app.probes[0].reject(new Error('boom'));
	await Promise.all([first, second]);

	assert.equal(error.mock.callCount(), 1);
	connection.probe();
	assert.equal(app.probes.length, 2);
});

test('coming back online is acted on at once the first time, and then not more often than every while', (t) => {
	const { connection, app } = harness(t);
	const delays = [];
	let runs = 0;
	let pending = null;
	whenBackOnline(connection, {
		now: () => app.now,
		setTimer: (callback, delayMs) => { delays.push(delayMs); pending = callback; },
		run: () => { runs += 1; },
	});
	const outage = () => { connection.report('unreachable'); connection.report('reachable'); };

	connection.report('reachable');
	assert.deepEqual(delays, []);

	outage();
	pending();
	app.now += 1000;
	outage();
	outage();

	assert.equal(runs, 1);
	assert.deepEqual(delays, [0, MIN_RECONNECT_INTERVAL_MS - 1000]);
});

test('a clock set back does not delay what follows reconnecting', () => {
	let time = 1_000_000;
	let listener;
	const delays = [];
	whenBackOnline({ subscribe: (subscriber) => { listener = subscriber; return () => {}; } }, {
		now: () => time,
		setTimer: (callback, delayMs) => { delays.push(delayMs); callback(); },
		run: () => {},
	});
	listener({ kind: 'online' }, { kind: 'offline', since: 0 });
	time -= 3_600_000;

	listener({ kind: 'online' }, { kind: 'offline', since: 0 });

	assert.equal(delays[1], MIN_RECONNECT_INTERVAL_MS);
});
