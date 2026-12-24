import test from 'node:test';
import assert from 'node:assert/strict';

import { createMailAgeLine, UPDATING_LINE_DELAY_MS } from '../src/frontend/mail_age_line.js';

const NOON = new Date(2026, 11, 24, 12, 0).getTime();
const OFFLINE = { kind: 'offline', since: NOON };
const ONLINE = { kind: 'online' };

function harness() {
	const app = { now: NOON, timers: [], text: null };
	const line = createMailAgeLine({
		now: () => app.now,
		setTimer: (callback, delayMs) => {
			const timer = { callback, delayMs };
			app.timers = [...app.timers, timer];
			return () => { app.timers = app.timers.filter((other) => other !== timer); };
		},
		show: (text) => { app.text = text; },
	});
	const elapse = () => app.timers.splice(0).forEach((timer) => timer.callback());
	return { line, app, elapse };
}

test('saved mail is only mentioned if updating it takes a while', () => {
	const { line, app, elapse } = harness();

	line.restored(NOON - 60_000);
	assert.equal(app.text, null);
	assert.deepEqual(app.timers.map((timer) => timer.delayMs), [UPDATING_LINE_DELAY_MS]);
	elapse();
	assert.match(app.text, /^Updating… showing mail from .*59/);

	line.received(NOON);
	assert.equal(app.text, null);
});

test('offline, the line says from when the mail is, until fresh mail shows', () => {
	const { line, app, elapse } = harness();
	line.received(NOON);
	assert.equal(app.text, null);

	line.connectionChanged(OFFLINE);
	assert.match(app.text, /^Offline\. Showing mail from .*00.*\.$/);

	line.connectionChanged(ONLINE);
	assert.equal(app.text, null);
	elapse();
	assert.match(app.text, /^Updating…/);
	line.received(NOON + 1);
	assert.equal(app.text, null);
});

test('mail from another day is given with its date', () => {
	const { line, app } = harness();
	line.received(NOON);
	line.connectionChanged(OFFLINE);
	const today = app.text;

	app.now = NOON + 24 * 60 * 60 * 1000;
	line.refresh();

	assert.notEqual(app.text, today);
	assert.match(app.text, /24/);
});

test('with no mail shown there is no line', () => {
	const { line, app } = harness();
	line.connectionChanged(OFFLINE);
	assert.equal(app.text, null);

	line.received(NOON);
	line.cleared();

	assert.equal(app.text, null);
});
