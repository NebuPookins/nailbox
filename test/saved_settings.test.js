/** Settings from the server, saved for when it can't be reached. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { OfflineError } from '../src/frontend/connection.js';
import { createSavedSettings } from '../src/frontend/saved_settings.js';
import { quiet } from './support/async.js';
import { failed, ok } from './support/thread_data_fixtures.js';

const SENT = ['sent@example.com'];
const KEPT = ['kept@example.com'];
const UNREACHABLE = { ok: false, error: Object.assign(new TypeError('Failed to fetch'), { unreachable: true }) };
const NAME = 'trustedImageSenders';

function setup({ offline = false, confirmed = true, kept = null } = {}) {
	const saves = [];
	const settings = createSavedSettings({
		savedMail: {
			readSetting: async () => kept,
			saveSetting: (name, value) => { saves.push([name, value]); },
		},
		isOffline: () => offline,
		isAccountConfirmed: () => confirmed,
	});
	return { settings, saves };
}

const answering = (result) => async () => result;
const unasked = async () => assert.fail('asked the server');

test('what the server sent is returned, and saved once the account is confirmed', async () => {
	const { settings, saves } = setup();

	assert.deepEqual(await settings.load(NAME, answering(ok(SENT))), ok(SENT));

	assert.deepEqual(saves, [[NAME, SENT]]);
});

test('nothing is saved while the account is unconfirmed', async () => {
	const { settings, saves } = setup({ confirmed: false });

	assert.deepEqual(await settings.load(NAME, answering(ok(SENT))), ok(SENT));
	await settings.saveChanged(NAME, answering(ok(SENT)));

	assert.deepEqual(saves, []);
});

test('the saved value stands in when the server cannot be reached, or while offline', async () => {
	const unreachable = setup({ kept: KEPT });
	const offline = setup({ offline: true, kept: KEPT });

	assert.deepEqual(await unreachable.settings.load(NAME, answering(UNREACHABLE)), ok(KEPT));
	assert.deepEqual(await offline.settings.load(NAME, unasked), ok(KEPT));
});

test('with nothing saved, not reaching the server is a failure', async (t) => {
	quiet(t);

	assert.deepEqual(await setup().settings.load(NAME, answering(UNREACHABLE)), UNREACHABLE);
	const offline = await setup({ offline: true }).settings.load(NAME, unasked);
	assert.equal(offline.ok, false);
	assert.ok(offline.error instanceof OfflineError);
});

test('any other error is passed on, even with a value saved', async () => {
	const { settings } = setup({ kept: KEPT });
	const error = failed(500);

	assert.deepEqual(await settings.load(NAME, answering(error)), error);
	await assert.rejects(settings.forViewer(NAME, answering(error), []), error.error);
});

test('the viewer does with the fallback only while offline', async (t) => {
	quiet(t);

	assert.deepEqual(await setup({ offline: true }).settings.forViewer(NAME, unasked, []), []);
	await assert.rejects(setup().settings.forViewer(NAME, answering(UNREACHABLE), []), UNREACHABLE.error);
});
