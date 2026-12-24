/** Starting from the saved mail, and what the server then says about it. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAppShellController, ERASE_FAILED, OTHER_ACCOUNT_ERASE_FAILED, RESTORE_GRACE_MS } from '../src/frontend/app_shell_controller.js';
import { OfflineError } from '../src/frontend/connection.js';
import { settle } from './support/async.js';

const ME = 'me@example.com';
const CONNECTED = { ok: true, value: { configured: true, connected: true, emailAddress: ME } };
const UNREACHABLE = { ok: false, error: Object.assign(new TypeError('Failed to fetch'), { unreachable: true }) };
const BOOTSTRAP = ['render connected', 'refresh', 'labels'];

function launch(t, { saved = null, status = CONNECTED, disconnect = { ok: true, value: null }, offline = false, erased = true, claimed = true, waiting = 0, agrees = true, read = async () => saved, updateUi = async () => {} } = {}) {
	t.mock.method(console, 'error', () => {});
	t.mock.method(console, 'info', () => {});
	t.mock.method(console, 'warn', () => {});
	let timers = [];
	const claims = [];
	const log = [];
	const announced = [];
	const app = { auth: { kind: 'unknown' }, shown: false, status, offline, waiting };
	const controller = createAppShellController({
		queue: { load: async () => {}, waitingCount: () => app.waiting, discard: () => { const count = app.waiting; app.waiting = 0; return count; } },
		confirm: (question) => { announced.push(question); return agrees; },
		appApi: {
			async loadAuthStatus() { return app.status; },
			async disconnectGmail() { return disconnect; },
		},
		getAuthStatus: () => app.auth,
		setAuthStatus: (next) => { app.auth = next; },
		savedMail: {
			readMailbox: read,
			erase: async () => { log.push('erase'); return erased; },
			claim: async (emailAddress) => { claims.push(emailAddress); return claimed; },
		},
		showRestoredMail: async () => () => { app.shown = true; log.push('show saved'); },
		setTimer: (callback, delayMs) => {
			const timer = { callback, delayMs };
			timers = [...timers, timer];
			return () => { timers = timers.filter((other) => other !== timer); };
		},
		hasShownMail: () => app.shown,
		discardShownMail: () => { app.shown = false; log.push('discard'); },
		loadGroupingRules: async () => {},
		loadLabels: async () => { log.push('labels'); return { ok: true, value: undefined }; },
		updateUiWithThreadsFromServer: async () => { log.push('refresh'); await updateUi(); },
		syncThreadsFromGoogle: async () => { log.push('sync'); },
		renderConnectedState: () => { log.push('render connected'); },
		renderDisconnectedState: () => { app.shown = false; log.push('render disconnected'); },
		renderSetupNeededState: () => { app.shown = false; log.push('render setup'); },
		renderUnreachableState: () => { log.push('render unreachable'); },
		threadUpdatesConnection: {
			connect: () => log.push('connect'),
			reconnect: () => log.push('reconnect'),
			disconnect: () => log.push('disconnect'),
		},
		messengerGetter: () => ({ error: (message) => announced.push(message), info: () => ({ update() {} }) }),
		isOffline: () => app.offline,
	});
	/** Fires the timers waiting, and says how long they were for. */
	const elapse = async () => {
		const due = timers;
		timers = [];
		due.forEach(({ callback }) => callback());
		await settle();
		return due.map(({ delayMs }) => delayMs);
	};
	return { controller, app, log, announced, claims, elapse };
}

const SAVED = { emailAddress: ME, savedAt: 1, mailbox: {} };

test('saved mail shows first, and stays when the server confirms the account', async (t) => {
	const { controller, log, app } = launch(t, { saved: SAVED });

	const result = await controller.initialize();

	assert.deepEqual(result, { ok: true, value: 'connected' });
	assert.deepEqual(log, ['show saved', ...BOOTSTRAP, 'connect']);
	assert.deepEqual(app.auth, { kind: 'confirmed', emailAddress: ME });
});

test('saved mail keeps showing when Nailbox cannot be reached, marked as unconfirmed', async (t) => {
	const { controller, log, app, announced } = launch(t, { saved: SAVED, status: UNREACHABLE });

	const result = await controller.initialize();

	assert.deepEqual(result, { ok: true, value: 'unreachable' });
	assert.deepEqual(log, ['show saved']);
	assert.deepEqual(app.auth, { kind: 'restored', emailAddress: ME });
	assert.deepEqual(announced, []);
});

test('with nothing saved, not reaching Nailbox says so, and recovers once it can be reached', async (t) => {
	const { controller, log, app } = launch(t, { status: UNREACHABLE });

	await controller.initialize();
	assert.deepEqual(log, ['render unreachable']);

	app.status = CONNECTED;
	await controller.reconnected();
	assert.deepEqual(log.slice(1), [...BOOTSTRAP, 'reconnect']);
});

for (const [name, status, rendered] of [
	['not connected', { configured: true, connected: false }, 'render disconnected'],
	['not configured', { configured: false, connected: false }, 'render setup'],
]) {
	test(`saved mail is erased when the server says Gmail is ${name}`, async (t) => {
		const { controller, log } = launch(t, { saved: SAVED, status: { ok: true, value: status } });

		await controller.initialize();

		assert.deepEqual(log, ['show saved', 'disconnect', rendered, 'erase']);
	});
}

test('saved mail of another account is taken off the screen and erased', async (t) => {
	const other = { ok: true, value: { configured: true, connected: true, emailAddress: 'other@example.com' } };
	const { controller, log, app } = launch(t, { saved: SAVED, status: other });

	await controller.initialize();

	assert.deepEqual(log, ['show saved', 'discard', 'erase', ...BOOTSTRAP, 'connect']);
	assert.equal(app.auth.emailAddress, 'other@example.com');
});

test('a server error leaves saved mail showing, and is returned', async (t) => {
	const failure = { ok: false, error: new Error('500') };
	const { controller, log } = launch(t, { saved: SAVED, status: failure });

	assert.deepEqual(await controller.initialize(), { ok: false, error: failure.error });
	assert.deepEqual(log, ['show saved']);
});

test('disconnecting erases what is saved', async (t) => {
	const { controller, log, app } = launch(t);

	assert.deepEqual(await controller.disconnectGmail(), { ok: true });

	assert.deepEqual(log, ['disconnect', 'render disconnected', 'erase']);
	assert.deepEqual(app.auth, { kind: 'disconnected' });
});

test('a disconnect that does not go through changes nothing and says why', async (t) => {
	const refused = { ok: false, error: new OfflineError("You're offline, so nothing was changed.") };
	const { controller, log, announced } = launch(t, { disconnect: refused });

	assert.deepEqual(await controller.disconnectGmail(), { ok: false });

	assert.deepEqual(log, []);
	assert.deepEqual(announced, ["You're offline, so nothing was changed."]);
});

test('Sync Gmail while offline says so and does nothing', async (t) => {
	const { controller, log, announced } = launch(t, { offline: true });

	await controller.refreshNow();

	assert.deepEqual(log, []);
	assert.deepEqual(announced, ["You're offline, so Gmail wasn't synced."]);
});

const NOT_CONNECTED = { ok: true, value: { configured: true, connected: false } };
const OTHER = { ok: true, value: { configured: true, connected: true, emailAddress: 'other@example.com' } };

/** An app that has launched, with what happened while doing so forgotten. */
async function launched(t, options) {
	const harness = launch(t, options);
	await harness.controller.initialize();
	await settle();
	harness.log.length = 0;
	return harness;
}

/** A promise, and what resolves it. */
function deferred() {
	let resolve;
	const promise = new Promise((done) => { resolve = done; });
	return { promise, resolve };
}

for (const [name, status, expected, account] of [
	['disconnected', NOT_CONNECTED, ['disconnect', 'render disconnected', 'erase'], { kind: 'disconnected' }],
	['no longer set up', { ok: true, value: { configured: false, connected: false } }, ['disconnect', 'render setup', 'erase'], { kind: 'setup-needed' }],
	['another account', OTHER, ['discard', 'erase', ...BOOTSTRAP, 'reconnect'], { kind: 'confirmed', emailAddress: 'other@example.com' }],
]) {
	test(`a check that finds Gmail ${name} takes that in`, async (t) => {
		const { controller, app, log } = await launched(t);
		app.status = status;

		await controller.checkAccount();
		await settle();
		await controller.checkAccount();
		await settle();

		assert.deepEqual(log, expected);
		assert.deepEqual(app.auth, account);
	});
}

test('a check that finds the account unchanged, or gets no answer, reloads nothing', async (t) => {
	const { controller, app, log } = await launched(t);

	await controller.checkAccount();
	app.status = UNREACHABLE;
	await controller.checkAccount();
	await settle();

	assert.deepEqual(log, []);
});

test('an answer asked for before a disconnect is not acted on', async (t) => {
	const { controller, app, log } = await launched(t);
	const answer = deferred();
	app.status = answer.promise;
	const check = controller.checkAccount();
	await controller.disconnectGmail();
	log.length = 0;

	answer.resolve(CONNECTED);
	await check;
	await settle();

	assert.deepEqual(log, []);
	assert.deepEqual(app.auth, { kind: 'disconnected' });
});

test('a check answered while the launch is still under way leaves it to the launch', async (t) => {
	const restore = deferred();
	const { controller, app, log } = launch(t, { status: NOT_CONNECTED, read: () => restore.promise });
	const launching = controller.initialize();

	await controller.checkAccount();
	restore.resolve(null);
	await launching;
	await settle();

	assert.deepEqual(log, ['disconnect', 'render disconnected', 'erase']);
	assert.deepEqual(app.auth, { kind: 'disconnected' });
});

test('a check asked while offline is left to reconnecting', async (t) => {
	const { controller, app, log } = await launched(t);
	app.offline = true;
	app.status = NOT_CONNECTED;

	await controller.checkAccount();
	await settle();

	assert.deepEqual(log, []);
});

test('live updates are not opened for an account disconnected while its mail was loading', async (t) => {
	const loading = deferred();
	const { controller, log } = launch(t, { updateUi: () => loading.promise });
	const launching = controller.initialize();
	await settle();

	await controller.disconnectGmail();
	loading.resolve();
	await launching;

	assert.equal(log.includes('connect'), false);
});

for (const [name, run] of [
	['disconnecting', async ({ controller }) => { await controller.disconnectGmail(); }],
	['learning at launch of a disconnect', async ({ controller, app }) => { app.status = NOT_CONNECTED; await controller.initialize(); }],
]) {
	test(`saved mail that cannot be erased is announced when ${name}`, async (t) => {
		const harness = launch(t, { erased: false });

		await run(harness);

		assert.deepEqual(harness.announced, [ERASE_FAILED]);
	});
}

test('mail of another account that may remain saved is announced', async (t) => {
	const { controller, announced } = launch(t, { saved: SAVED, status: OTHER, claimed: false });

	await controller.initialize();
	await settle();

	assert.deepEqual(announced, [OTHER_ACCOUNT_ERASE_FAILED]);
});

test('the confirmed account claims the saved mail', async (t) => {
	const { controller, claims } = launch(t);

	await controller.initialize();

	assert.deepEqual(claims, [ME]);
});

test('saved mail that is not ready soon after the server answers is given up on for good', async (t) => {
	const restore = deferred();
	const { controller, app, log, elapse } = launch(t, { read: () => restore.promise });
	const launching = controller.initialize();
	await settle();

	assert.deepEqual(await elapse(), [RESTORE_GRACE_MS]);
	assert.deepEqual(await launching, { ok: true, value: 'connected' });
	restore.resolve(SAVED);
	await settle();

	assert.deepEqual(log, [...BOOTSTRAP, 'connect']);
	assert.deepEqual(app.auth, { kind: 'confirmed', emailAddress: ME });
});

test('without an answer from the server, the saved mail is waited for however long it takes', async (t) => {
	const restore = deferred();
	const { controller, log, elapse } = launch(t, { status: UNREACHABLE, read: () => restore.promise });
	const launching = controller.initialize();
	await settle();

	await elapse();
	restore.resolve(SAVED);

	assert.deepEqual(await launching, { ok: true, value: 'unreachable' });
	assert.deepEqual(log, ['show saved']);
});

const EXPIRED = { ok: true, value: { configured: true, connected: false, signInExpired: true, emailAddress: ME } };

test('an expired sign-in keeps the saved mail and what is waiting to be sent', async (t) => {
	const { controller, app, log, announced } = launch(t, { saved: SAVED, status: EXPIRED, waiting: 2 });

	const result = await controller.initialize();

	assert.deepEqual(result, { ok: true, value: 'expired' });
	assert.deepEqual(log, ['show saved', 'render connected', 'refresh', 'connect']);
	assert.deepEqual(app.auth, { kind: 'expired', emailAddress: ME });
	assert.equal(app.waiting, 2);
	assert.deepEqual(announced, []);
});

test('signing in again with the same account keeps everything', async (t) => {
	const { controller, app, log } = await launched(t, { saved: SAVED, status: EXPIRED, waiting: 2 });
	app.status = CONNECTED;

	await controller.checkAccount();
	await settle();

	assert.deepEqual(app.auth, { kind: 'confirmed', emailAddress: ME });
	assert.equal(log.includes('erase'), false);
	assert.equal(app.waiting, 2);
});

test('signing in with another account erases, saying what was dropped', async (t) => {
	const { controller, app, log, announced } = await launched(t, { saved: SAVED, status: EXPIRED, waiting: 2 });
	app.status = OTHER;

	await controller.checkAccount();
	await settle();

	assert.equal(log.includes('erase'), true);
	assert.deepEqual(announced, ['Another Gmail account is connected, so 2 changes waiting to be sent were dropped.']);
});

test('a disconnect made elsewhere drops what is waiting and says how many', async (t) => {
	const { controller, announced } = launch(t, { status: NOT_CONNECTED, waiting: 3 });

	await controller.initialize();

	assert.deepEqual(announced, ['Gmail was disconnected, so 3 changes waiting to be sent were dropped.']);
});

test('disconnecting with changes waiting asks first, and can be called off', async (t) => {
	const { controller, log, announced, app } = launch(t, { waiting: 2, agrees: false });

	assert.deepEqual(await controller.disconnectGmail(), { ok: false });

	assert.deepEqual(log, []);
	assert.equal(app.waiting, 2);
	assert.deepEqual(announced, ['2 changes are waiting to be sent, and will be lost if you disconnect. Disconnect anyway?']);
});

test('disconnecting after agreeing loses the changes without saying so again', async (t) => {
	const { controller, log, announced } = launch(t, { waiting: 1 });

	assert.deepEqual(await controller.disconnectGmail(), { ok: true });

	assert.equal(log.includes('erase'), true);
	assert.equal(announced.length, 1);
});
