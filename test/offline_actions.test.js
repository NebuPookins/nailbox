/** Actions while Nailbox can't be reached: all refused before anything changes. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createRefuseWhileOffline } from '../src/frontend/connection.js';
import { createThreadActionController } from '../src/frontend/thread_action_controller.js';
import { createThreadListStore } from '../src/frontend/thread_list_store.js';
import { createThreadViewerController } from '../src/frontend/thread_viewer_controller.js';
import { bundle, mailbox, NOW, thread } from './support/mailbox_fixtures.js';
import { threadData } from './support/thread_data_fixtures.js';

const OFFLINE = "You're offline, so nothing was changed.";
const RAISED = { kind: 'waiting', raiseAt: NOW - 1, hiddenUntilRaised: false };
const FACTS = mailbox(
	[thread('a', { followUp: RAISED }), thread('t1'), thread('t2')],
	{ bundles: [bundle('g', ['t1', 't2'])] },
);
const SEEN = { messageIds: ['m-a'], lastUpdated: NOW };

/** An API of which every call succeeds, and is recorded. */
function recordingApi(sent) {
	return new Proxy({}, {
		get: (target, name) => async () => {
			sent.push(name);
			const value = name === 'archiveBundle'
				? { threadIds: ['t1', 't2'], skippedThreadIds: [], failedThreadIds: [] }
				: 'raw';
			return { ok: true, value };
		},
	});
}

function setup() {
	const app = { offline: false, renders: 0 };
	const sent = [];
	const announcements = [];
	const messengerGetter = () => ({
		error: (message) => announcements.push({ type: 'error', message }),
		info(message) {
			announcements.push({ type: 'info', message });
			return { update: (update) => announcements.push(update) };
		},
	});
	const threadList = createThreadListStore({ now: () => NOW, render: () => { app.renders += 1; } });
	threadList.snapshotReceived(FACTS, threadList.snapshotRequested());
	const appApi = recordingApi(sent);
	const isOffline = () => app.offline;
	const refuseWhileOffline = createRefuseWhileOffline({ isOffline }, messengerGetter);
	const actions = createThreadActionController({
		appApi, messengerGetter, threadList, isOffline, refuseWhileOffline, refreshThreadList() {}, forgetThreadData() {},
	});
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

const PICKER = { threadId: 'a', subject: 's', setTitle() {}, setThreadId() {}, show: () => assert.fail('opened a picker'), hideThreadViewer: () => assert.fail('closed the viewer') };

const EVERY_ACTION = {
	hideThread: (actions) => actions.hideThread('a', { type: 'when-i-have-time' }, SEEN),
	hideBundle: (actions) => actions.hideBundle('g', { type: 'when-i-have-time' }, actions.seenInBundle('g')),
	archiveThread: (actions) => actions.archiveThread('a', SEEN),
	deleteThread: (actions) => actions.deleteThread('a', SEEN),
	markThreadAsSpam: (actions) => actions.markThreadAsSpam('a', SEEN),
	archiveBundle: (actions) => actions.archiveBundle('g'),
	labelBundle: (actions) => actions.labelBundle('g', 'Label_1', actions.seenInBundle('g')),
	markNoReplyNeeded: (actions) => actions.markNoReplyNeeded({ threadId: 'a' }),
	markNotARealReply: (actions) => actions.markNotARealReply('a'),
	moveThreadToLabel: (actions) => actions.moveThreadToLabel('a', 'Label_1', SEEN),
	setStarred: (actions) => actions.setStarred({ threadId: 'a', starred: true }),
	createBundle: (actions) => actions.createBundle(['a', 't1']),
	editBundle: (actions) => actions.editBundle('g', ['a', 't1'], []),
	ungroupBundle: (actions) => actions.ungroupBundle('g'),
};

const PICKERS = {
	openLabelPicker: (actions) => actions.openLabelPicker(PICKER),
	switchFromThreadViewerToLabelPicker: (actions) => actions.switchFromThreadViewerToLabelPicker(PICKER),
};

test('the list of actions above is complete', () => {
	const { actions } = setup();
	const reads = ['seenInList', 'seenInBundle'];

	assert.deepEqual(
		Object.keys(actions).filter((name) => !reads.includes(name)).sort(),
		Object.keys({ ...EVERY_ACTION, ...PICKERS }).sort(),
	);
});

for (const [name, act] of Object.entries({ ...EVERY_ACTION, ...PICKERS })) {
	test(`${name} is refused while offline, changing nothing`, async () => {
		const { app, sent, announcements, threadList, actions } = setup();
		app.offline = true;
		const before = threadList.mailbox();
		const renders = app.renders;

		await act(actions);

		assert.deepEqual(sent, []);
		assert.equal(app.renders, renders);
		assert.deepEqual(threadList.mailbox(), before);
		assert.deepEqual(announcements, [{ type: 'error', message: OFFLINE }]);
	});
}

for (const [name, act] of Object.entries({ 'a thread': EVERY_ACTION.archiveThread, 'a bundle': EVERY_ACTION.archiveBundle })) {
	test(`Undo of archiving ${name} stays on offer when pressed offline, and works later`, async () => {
		const { app, sent, announcements, actions } = setup();
		await act(actions);
		const { action } = announcements.at(-1);
		app.offline = true;
		const sentBefore = sent.length;

		await action.onClick();

		assert.equal(sent.length, sentBefore);
		assert.equal(announcements.at(-1).message, OFFLINE);
		app.offline = false;
		await announcements.at(-1).action.onClick();
		assert.ok(sent.slice(sentBefore).includes('unarchiveThread'));
		assert.equal(announcements.at(-1).type, 'success');
	});
}

for (const [name, act] of Object.entries({
	archive: (viewer, hideModal) => viewer.archiveCurrentThread({ threadId: 'a', seen: SEEN, hideModal }),
	delete: (viewer, hideModal) => viewer.deleteCurrentThread({ threadId: 'a', seen: SEEN, hideModal }),
	spam: (viewer, hideModal) => viewer.markCurrentThreadAsSpam({ threadId: 'a', seen: SEEN, hideModal }),
	'not a real reply': (viewer, hideModal) => viewer.markCurrentThreadAsNotARealReply({ threadId: 'a', hideModal }),
	later: (viewer, hideModal) => viewer.showLaterPicker({ threadId: 'a', seen: SEEN, hideModal, openLaterPicker: () => assert.fail('opened the picker') }),
})) {
	test(`the viewer stays open when ${name} is refused for being offline`, async () => {
		const { app, sent, announcements, viewer } = setup();
		app.offline = true;

		await act(viewer, () => assert.fail('closed the viewer'));

		assert.deepEqual(sent, []);
		assert.equal(announcements.at(-1).message, OFFLINE);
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
