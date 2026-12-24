import test from 'node:test';
import assert from 'node:assert/strict';

import { createAppShellController, isServerAccountKnown, senderOf } from '../src/frontend/app_shell_controller.js';
import { quiet } from './support/async.js';

function createMessengerGetter() {
	const events = [];
	return {
		events,
		messengerGetter() {
			return {
				error(message) {
					events.push({
						type: 'error',
						message,
					});
				},
				info(message) {
					events.push({
						type: 'info',
						message,
					});
					return {
						update(payload) {
							events.push(payload);
						},
					};
				},
			};
		},
	};
}

/** The dependencies that don't matter to a test: nothing saved, and online. */
const NOTHING_SAVED = {
	savedMail: { readMailbox: async () => null, erase: async () => true, claim: async () => true },
	setTimer: () => () => {},
	showRestoredMail: async () => { throw new Error('unused'); },
	hasShownMail: () => false,
	discardShownMail: () => { throw new Error('unused'); },
	renderUnreachableState: () => { throw new Error('unused'); },
	isOffline: () => false,
};

test('actions can be sent only as an account the server has named', () => {
	const emailAddress = 'me@example.com';
	assert.deepEqual(senderOf({ kind: 'confirmed', emailAddress }), { address: emailAddress, status: 'confirmed' });
	assert.deepEqual(senderOf({ kind: 'expired', emailAddress }), { address: emailAddress, status: 'expired' });
	assert.deepEqual(senderOf({ kind: 'restored', emailAddress }), { address: emailAddress, status: 'unconfirmed' });
	assert.deepEqual(senderOf({ kind: 'disconnected' }), { address: null, status: 'unconfirmed' });
	assert.equal(isServerAccountKnown({ kind: 'expired', emailAddress }), true);
	assert.equal(isServerAccountKnown({ kind: 'restored', emailAddress }), false);
});

test('initialize renders setup-needed state when OAuth is not configured', async () => {
	const authStatus = { configured: false, connected: false };
	const renders = [];
	let account = { kind: 'unknown' };
	const controller = createAppShellController({
		queue: { load: async () => {}, waitingCount: () => 0, discard: () => 0 },
		confirm: () => true,
		...NOTHING_SAVED,
		appApi: {
			async loadAuthStatus() {
				return { ok: true, value: authStatus };
			},
		},
		getAuthStatus: () => account,
		loadGroupingRules: () => { throw new Error('unused'); },
		loadLabels: () => { throw new Error('unused'); },
		messengerGetter: createMessengerGetter().messengerGetter,
		renderConnectedState: () => { renders.push('connected'); },
		renderDisconnectedState: () => { renders.push('disconnected'); },
		renderSetupNeededState: () => { renders.push('setup'); },
		setAuthStatus: (value) => { account = value; },
		syncThreadsFromGoogle: () => { throw new Error('unused'); },
		threadUpdatesConnection: undefined,
		updateUiWithThreadsFromServer: () => { throw new Error('unused'); },
	});

	const result = await controller.initialize();

	assert.deepEqual(result, { ok: true, value: 'setup-needed' });
	assert.deepEqual(renders, ['setup']);
});

test('initialize bootstraps a connected session and opens thread updates connection', async () => {
	const authStatus = {
		configured: true,
		connected: true,
		emailAddress: 'me@example.com',
	};
	const calls = [];
	const { events, messengerGetter } = createMessengerGetter();
	const threadUpdatesConnection = {
		connect() {
			calls.push('connectThreadUpdates');
		},
		disconnect() {
			calls.push('disconnectThreadUpdates');
		},
	};
	let account = { kind: 'unknown' };
	const controller = createAppShellController({
		queue: { load: async () => {}, waitingCount: () => 0, discard: () => 0 },
		confirm: () => true,
		...NOTHING_SAVED,
		appApi: {
			async loadAuthStatus() {
				calls.push('loadAuthStatus');
				return { ok: true, value: authStatus };
			},
		},
		getAuthStatus: () => account,
		loadGroupingRules: async () => { calls.push('loadGroupingRules'); },
		loadLabels: async () => { calls.push('loadLabels'); return { ok: true, value: undefined }; },
		messengerGetter,
		renderConnectedState: () => { calls.push('renderConnectedState'); },
		renderDisconnectedState: () => { calls.push('renderDisconnectedState'); },
		renderSetupNeededState: () => { calls.push('renderSetupNeededState'); },
		setAuthStatus: (value) => { account = value; },
		syncThreadsFromGoogle: async (messenger) => { calls.push(['syncThreadsFromGoogle', Boolean(messenger)]); },
		threadUpdatesConnection,
		updateUiWithThreadsFromServer: async (messenger) => { calls.push(['updateUiWithThreadsFromServer', Boolean(messenger)]); },
	});

	const result = await controller.initialize();

	assert.deepEqual(result, { ok: true, value: 'connected' });
	assert.deepEqual(calls, [
		'loadAuthStatus',
		'renderConnectedState',
		'loadGroupingRules',
		['updateUiWithThreadsFromServer', true],
		'loadLabels',
		'connectThreadUpdates',
	]);
	assert.deepEqual(events, [
		{ type: 'info', message: 'Loading cached threads...' },
	]);
});

test('initialize returns error result when loadAuthStatus fails', async () => {
	const renders = [];
	const controller = createAppShellController({
		queue: { load: async () => {}, waitingCount: () => 0, discard: () => 0 },
		confirm: () => true,
		...NOTHING_SAVED,
		appApi: {
			async loadAuthStatus() {
				return { ok: false, error: new Error('Network error') };
			},
		},
		getAuthStatus: () => ({ kind: 'unknown' }),
		loadGroupingRules: () => { throw new Error('unused'); },
		loadLabels: () => { throw new Error('unused'); },
		messengerGetter: createMessengerGetter().messengerGetter,
		renderConnectedState: () => { renders.push('connected'); },
		renderDisconnectedState: () => { renders.push('disconnected'); },
		renderSetupNeededState: (message) => { renders.push(message || 'setup'); },
		setAuthStatus: () => {},
		syncThreadsFromGoogle: () => { throw new Error('unused'); },
		threadUpdatesConnection: undefined,
		updateUiWithThreadsFromServer: () => { throw new Error('unused'); },
	});

	const result = await controller.initialize();

	assert.deepEqual(result, { ok: false, error: new Error('Network error') });
	assert.deepEqual(renders, ['Failed to load authentication status. Please check your connection and try again.']);
});

test('disconnectGmail clears the local auth session and renders the disconnected state', async () => {
	let account = { kind: 'confirmed', emailAddress: 'me@example.com' };
	const renders = [];
	const threadUpdatesConnection = {
		connect() {
			renders.push('connectThreadUpdates');
		},
		disconnect() {
			renders.push('disconnectThreadUpdates');
		},
	};
	const controller = createAppShellController({
		queue: { load: async () => {}, waitingCount: () => 0, discard: () => 0 },
		confirm: () => true,
		...NOTHING_SAVED,
		appApi: {
			async disconnectGmail() {
				renders.push('disconnectRequest');
				return { ok: true, value: null };
			},
		},
		getAuthStatus: () => account,
		loadGroupingRules: () => { throw new Error('unused'); },
		loadLabels: () => { throw new Error('unused'); },
		messengerGetter: createMessengerGetter().messengerGetter,
		renderConnectedState: () => {},
		renderDisconnectedState: (message) => { renders.push(message); },
		renderSetupNeededState: () => {},
		setAuthStatus: (value) => { account = value; },
		syncThreadsFromGoogle: () => { throw new Error('unused'); },
		threadUpdatesConnection,
		updateUiWithThreadsFromServer: () => { throw new Error('unused'); },
	});

	const result = await controller.disconnectGmail();

	assert.deepEqual(result, { ok: true });
	assert.deepEqual(account, { kind: 'disconnected' });
	assert.deepEqual(renders, ['disconnectRequest', 'disconnectThreadUpdates', 'Gmail disconnected.']);
});

/** A controller showing the confirmed account's mail, whose status answers the test chooses. */
async function connectedController() {
	const me = { configured: true, connected: true, emailAddress: 'me@example.com' };
	const app = { answer: { ok: true, value: me }, account: { kind: 'unknown' }, applied: [], timers: [], offline: false, erased: 0 };
	const controller = createAppShellController({
		queue: { load: async () => {}, waitingCount: () => 0, discard: () => 0 },
		confirm: () => true,
		...NOTHING_SAVED,
		savedMail: { readMailbox: async () => null, erase: async () => { app.erased += 1; return true; }, claim: async () => true },
		setTimer: (callback) => { app.timers.push(callback); return () => {}; },
		discardShownMail: () => {},
		isOffline: () => app.offline,
		appApi: { async loadAuthStatus() { return app.answer; } },
		getAuthStatus: () => app.account,
		loadGroupingRules: async () => {},
		loadLabels: async () => ({ ok: true, value: undefined }),
		messengerGetter: createMessengerGetter().messengerGetter,
		renderConnectedState: () => {},
		renderDisconnectedState: () => {},
		renderSetupNeededState: () => {},
		setAuthStatus: (value) => { app.account = value; app.applied.push(controller.sender()); },
		syncThreadsFromGoogle: async () => {},
		threadUpdatesConnection: undefined,
		updateUiWithThreadsFromServer: async () => {},
	});
	await controller.initialize();
	const elapse = async () => {
		app.timers.splice(0).forEach((callback) => callback());
		await new Promise((resolve) => setImmediate(resolve));
	};
	return { app, controller, elapse, me };
}

const CONFIRMED = { address: 'me@example.com', status: 'confirmed' };
const UNCONFIRMED = { address: 'me@example.com', status: 'unconfirmed' };

test('after the connection was lost nothing is sent until the server has named the account again', async (t) => {
	quiet(t);
	const { app, controller } = await connectedController();
	assert.deepEqual(controller.sender(), CONFIRMED);

	controller.doubtAccount();
	assert.deepEqual(controller.sender(), UNCONFIRMED);
	assert.equal(app.account.kind, 'confirmed');

	await controller.reconnected();
	assert.deepEqual(controller.sender(), CONFIRMED);
});

test('a status asked for before the connection was lost does not confirm the account', async (t) => {
	quiet(t);
	const { app, controller, me } = await connectedController();
	let answer;
	app.answer = new Promise((resolve) => { answer = resolve; });
	const reconnecting = controller.reconnected();

	controller.doubtAccount();
	answer({ ok: true, value: me });
	await reconnecting;

	assert.deepEqual(controller.sender(), UNCONFIRMED);
});

test('a status check that fails after reconnecting is tried again, and the queue is told', async (t) => {
	quiet(t);
	const { app, controller, elapse, me } = await connectedController();
	controller.doubtAccount();
	app.answer = { ok: false, error: Object.assign(new Error('Internal Server Error'), { status: 500 }) };
	await controller.reconnected();
	await elapse();
	assert.deepEqual(controller.sender(), UNCONFIRMED);

	app.answer = { ok: true, value: me };
	app.applied = [];
	await elapse();

	assert.deepEqual(controller.sender(), CONFIRMED);
	assert.deepEqual(app.applied, [CONFIRMED]);
});

test('another account found after an outage is never sent to as the old one', async (t) => {
	quiet(t);
	const { app, controller, me } = await connectedController();
	controller.doubtAccount();
	app.answer = { ok: true, value: { ...me, emailAddress: 'other@example.com' } };
	app.applied = [];

	await controller.reconnected();

	assert.deepEqual(app.applied, [{ address: 'other@example.com', status: 'confirmed' }]);
	assert.equal(app.erased, 1);
});
