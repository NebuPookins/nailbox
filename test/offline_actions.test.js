/** While Nailbox can't be reached: triage actions wait to be sent, the rest is refused. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createRefuseWhileOffline } from '../src/frontend/connection.js';
import { createThreadActionController } from './support/action_controller.js';
import { createThreadListStore } from '../src/frontend/thread_list_store.js';
import { createThreadViewerController } from '../src/frontend/thread_viewer_controller.js';
import { bundle, mailbox, NOW, thread } from './support/mailbox_fixtures.js';
import { threadData } from './support/thread_data_fixtures.js';
import { flush, queueHarness } from './support/queue_harness.js';
import { quiet } from './support/async.js';

const RAISED = { kind: 'waiting', raiseAt: NOW - 1, hiddenUntilRaised: false };
const OFFLINE_FACTS = mailbox(
	[thread('a', { followUp: RAISED }), thread('b'), thread('t1'), thread('t2')],
	{ bundles: [bundle('g', ['t1', 't2'])] },
);
const FACTS = mailbox(
	[thread('a', { followUp: RAISED }), thread('t1'), thread('t2')],
	{ bundles: [bundle('g', ['t1', 't2'])] },
);
const SEEN = { messageIds: ['m-a'], lastUpdated: NOW };

function setup() {
	const app = { offline: false };
	const announcements = [];
	const messengerGetter = () => ({
		error: (message) => announcements.push({ type: 'error', message }),
		info(message) {
			announcements.push({ type: 'info', message });
			return { update: (update) => announcements.push(update) };
		},
	});
	const threadList = createThreadListStore({ now: () => NOW, render: () => {} });
	threadList.snapshotReceived(FACTS, threadList.snapshotRequested());
	const isOffline = () => app.offline;
	const refuseWhileOffline = createRefuseWhileOffline({ isOffline }, messengerGetter);
	const sent = [];
	const appApi = new Proxy({}, { get: (target, name) => async () => { sent.push(name); return { ok: true, value: 'raw' }; } });
	const actions = createThreadActionController({ appApi, messengerGetter, threadList, isOffline });
	const viewer = createThreadViewerController({
		appApi,
		messengerGetter,
		isOffline,
		refuseWhileOffline,
		threadActionController: actions,
		getThreadData: async () => { throw new Error('nothing is to be downloaded'); },
		threadData: { held: () => null, readSaved: async () => null, refresh() {}, watch() {}, unwatch() {} },
	});
	return { app, sent, announcements, threadList, actions, viewer };
}

const PICKER = { threadId: 'a', subject: 's', setTitle() {}, setThreadId() {}, show() {}, hideThreadViewer() {} };

const WHEN_BACK = "It will be sent when you're back online.";

const EVERY_ACTION = {
	hideThread: (actions) => actions.hideThread('a', { type: 'when-i-have-time' }, SEEN),
	hideBundle: (actions) => actions.hideBundle('g', { type: 'when-i-have-time' }, actions.seenInBundle('g')),
	archiveThread: (actions) => actions.archiveThread('a', SEEN),
	deleteThread: (actions) => actions.deleteThread('a', SEEN),
	markThreadAsSpam: (actions) => actions.markThreadAsSpam('a', SEEN),
	archiveBundle: (actions) => actions.archiveBundle('g'),
	labelBundle: (actions) => actions.labelBundle('g', 'Label_1', actions.seenInBundle('g')),
	markNoReplyNeeded: (actions) => actions.markNoReplyNeeded({ threadId: 'a' }),
	markNotARealReply: (actions) => actions.markNotARealReply('a', ['m-a'], SEEN),
	moveThreadToLabel: (actions) => actions.moveThreadToLabel('a', 'Label_1', SEEN),
	setStarred: (actions) => actions.setStarred({ threadId: 'a', starred: true }),
	createBundle: (actions) => actions.createBundle(['a', 'b']),
	editBundle: (actions) => actions.editBundle('g', ['a', 't1'], []),
	ungroupBundle: (actions) => actions.ungroupBundle('g'),
};

const PICKERS = {
	openLabelPicker: (actions) => actions.openLabelPicker(PICKER),
	switchFromThreadViewerToLabelPicker: (actions) => actions.switchFromThreadViewerToLabelPicker(PICKER),
};

test('the list of actions above is complete', () => {
	const { actions } = setup();
	// undoWaiting is an Undo, covered with the dialog of waiting changes.
	const reads = ['seenInList', 'seenInBundle', 'undoWaiting'];

	assert.deepEqual(
		Object.keys(actions).filter((name) => !reads.includes(name)).sort(),
		Object.keys({ ...EVERY_ACTION, ...PICKERS }).sort(),
	);
});

for (const [name, act] of Object.entries(EVERY_ACTION)) {
	test(`${name} while offline is saved to be sent, and offers Undo`, async (t) => {
		quiet(t);
		const app = queueHarness({ offline: true, facts: OFFLINE_FACTS });

		const result = await act(app.actions);

		assert.deepEqual(result, { ok: true });
		assert.deepEqual(app.calls, []);
		assert.equal(app.queue.waitingCount(), 1);
		assert.equal(app.stored().length, 1);
		assert.ok(app.last().message.endsWith(WHEN_BACK), app.last().message);
		assert.equal(app.last().action.label, 'Undo');
	});
}

for (const [name, open] of Object.entries(PICKERS)) {
	test(`${name} opens its picker while offline`, () => {
		const { app, actions } = setup();
		app.offline = true;
		let isOpened = false;

		open({ openLabelPicker: (options) => actions.openLabelPicker({ ...options, show: () => { isOpened = true; } }), switchFromThreadViewerToLabelPicker: (options) => actions.switchFromThreadViewerToLabelPicker({ ...options, show: () => { isOpened = true; } }) });

		assert.equal(isOpened, true);
	});
}

for (const [name, act] of Object.entries({ 'a thread': EVERY_ACTION.archiveThread, 'a bundle': EVERY_ACTION.archiveBundle })) {
	test(`Undo of archiving ${name} offline puts it back, and nothing is ever sent`, async (t) => {
		quiet(t);
		const app = queueHarness({ offline: true });
		const before = app.shown();
		await act(app.actions);

		await app.last().action.onClick();

		assert.deepEqual(app.shown(), before);
		app.app.offline = false;
		app.queue.connectionChanged();
		await flush();
		assert.deepEqual(app.calls, []);
		assert.equal(app.queue.waitingCount(), 0);
		assert.equal(app.last().action, undefined);
	});
}

for (const [name, act] of Object.entries({
	archive: (viewer, hideModal) => viewer.archiveCurrentThread({ threadId: 'a', seen: SEEN, hideModal }),
	delete: (viewer, hideModal) => viewer.deleteCurrentThread({ threadId: 'a', seen: SEEN, hideModal }),
	spam: (viewer, hideModal) => viewer.markCurrentThreadAsSpam({ threadId: 'a', seen: SEEN, hideModal }),
	'not a real reply': (viewer, hideModal) => viewer.markCurrentThreadAsNotARealReply({ threadId: 'a', replyMessageIds: ['r1'], seen: SEEN, hideModal }),
	later: (viewer, hideModal) => viewer.showLaterPicker({ threadId: 'a', seen: SEEN, hideModal, openLaterPicker: () => false }),
})) {
	test(`the viewer closes on ${name} while offline`, async (t) => {
		quiet(t);
		const { app, viewer } = setup();
		app.offline = true;
		let isClosed = false;

		await act(viewer, () => { isClosed = true; });

		assert.equal(isClosed, true);
	});
}

test('a reply written offline is not sent, and stays', async () => {
	const { app, sent, announcements, viewer } = setup();
	app.offline = true;

	const result = await viewer.replyAll({
		threadId: 'a', emailAddress: 'me@example.com', body: 'Hi', inReplyTo: 'm-a',
		clearReply: () => assert.fail('cleared the reply'),
		hideModal: () => assert.fail('closed the viewer'),
	});

	assert.equal(result.ok, false);
	assert.deepEqual(sent, []);
	assert.deepEqual(announcements, [{ type: 'error', message: "You're offline, so the reply wasn't sent." }]);
});

/** The viewer's side of opening a thread. */
function opening(log) {
	let current = null;
	return {
		threadId: 'a',
		setThreadId: (id) => { current = id; },
		getCurrentThreadId: () => current,
		setTitle() {}, setSenders() {}, setReceivers() {}, setThreadsLoadingText() {},
		showLoading: () => log.push('loading'),
		hideLoading: () => log.push('loaded'),
		showModal: () => log.push('modal'),
		showThread: () => log.push('thread'),
		applyThreadData() {},
	};
}

test('a saved thread opens from the device without announcing a download', async () => {
	const announcements = [];
	const log = [];
	const viewer = createThreadViewerController({
		appApi: {},
		isOffline: () => true,
		refuseWhileOffline: () => assert.fail('opening a thread changes nothing'),
		messengerGetter: () => ({ error: (message) => announcements.push(message), info: (message) => announcements.push(message) }),
		threadActionController: {},
		getThreadData: async () => assert.fail('downloaded'),
		threadData: { held: () => null, readSaved: async () => threadData(['m-a']), refresh() {}, watch() {}, unwatch() {} },
	});

	await viewer.openThread(opening(log));

	assert.deepEqual(log, ['loading', 'modal', 'loaded', 'thread']);
	assert.deepEqual(announcements, []);
});

test('opening a thread that is not saved while offline says so at once', async () => {
	const { app, announcements, viewer } = setup();
	app.offline = true;
	const log = [];

	await viewer.openThread(opening(log));

	assert.deepEqual(log, ['loading', 'modal', 'loaded']);
	assert.deepEqual(announcements, [{ type: 'error', message: "This thread isn't saved on this device, so it can't be opened while offline." }]);
});
