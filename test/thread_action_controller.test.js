import test from 'node:test';
import assert from 'node:assert/strict';

import { filterSelectableLabels } from '../src/frontend/thread_action_controller.js';
import { createThreadActionController } from './support/action_controller.js';
import { createThreadListStore } from '../src/frontend/thread_list_store.js';
import { mailboxView } from '../src/shared/mailbox.js';
import { bundle, mailbox, NOW, rowIds, thread } from './support/mailbox_fixtures.js';

/** Drops the undo callback so events can be compared by type and message. */
function stripActions(events) {
	return events.map(({ action, ...rest }) => rest);
}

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
						update({ type, message, action }) {
							// An omitted action means "no action", same as null.
							events.push({ type, message, action: action ?? null });
						},
					};
				},
			};
		},
	};
}

const RAISED = { kind: 'waiting', raiseAt: NOW - 1, hiddenUntilRaised: false };

/** A loaded thread list: abc123, a bundle of t1 and t2, and two threads awaiting a reply. */
const FACTS = mailbox([
	thread('abc123'),
	thread('t1'),
	thread('t2'),
	thread('inbox1', { followUp: RAISED }),
	thread('sent1', { labelIds: ['SENT'], followUp: RAISED }),
], { bundles: [bundle('bundle-1', ['t1', 't2'])] });

function createThreadList() {
	const threadList = createThreadListStore({ now: () => NOW, render: () => {} });
	threadList.snapshotReceived(FACTS, threadList.snapshotRequested());
	return {
		threadList,
		/** The ids of the rows showing, once each. */
		shown: () => [...new Set(rowIds(mailboxView(threadList.mailbox(), NOW, 10)))].toSorted(),
		/** The server's next mailbox, without these threads. */
		refetchWithout(...threadIds) {
			const threads = FACTS.threads.filter((one) => !threadIds.includes(one.threadId));
			threadList.snapshotReceived({ ...FACTS, threads }, threadList.snapshotRequested());
		},
	};
}

const ALL_ROWS = ['abc123', 'bundle-1', 'inbox1', 'sent1'];
const without = (id) => ALL_ROWS.filter((row) => row !== id);

test('filterSelectableLabels removes hidden and reserved labels', () => {
	const labels = [
		{ id: 'Label_1', labelListVisibility: 'labelShow' },
		{ id: 'UNREAD', labelListVisibility: 'labelShow' },
		{ id: 'SENT', labelListVisibility: 'labelShow' },
		{ id: 'CUSTOM_HIDDEN', labelListVisibility: 'labelHide' },
	];

	assert.deepEqual(filterSelectableLabels(labels), [
		{ id: 'Label_1', labelListVisibility: 'labelShow' },
	]);
});

test('deleteThread confirms the thread removal after the API call succeeds', async () => {
	const { threadList, shown } = createThreadList();
	const { events, messengerGetter } = createMessengerGetter();
	const appApi = {
		async deleteThread(threadId) {
			assert.equal(threadId, 'abc123');
			return { ok: true, value: null };
		},
	};
	const controller = createThreadActionController({
		isOffline: () => false,
		refuseWhileOffline: () => false,
		threadList,
		appApi,
		messengerGetter,
	});

	const result = await controller.deleteThread('abc123', controller.seenInList('abc123'));

	assert.deepEqual(result, { ok: true });
	assert.deepEqual(shown(), without('abc123'));
	assert.deepEqual(stripActions(events), [
		{ type: 'info', message: 'Deleting thread abc123...' },
		{ type: 'success', message: 'Successfully deleted message abc123' },
	]);
	assert.equal(events.at(-1).action.label, 'Undo');
});

test('archiveThread reports a missing thread id without calling the API', async () => {
	const { threadList } = createThreadList();
	const { events, messengerGetter } = createMessengerGetter();
	let archiveCalled = false;
	const controller = createThreadActionController({
		isOffline: () => false,
		refuseWhileOffline: () => false,
		threadList,
		appApi: {
			async archiveThread() {
				archiveCalled = true;
			},
		},
		messengerGetter,
	});

	const result = await controller.archiveThread('', null);

	assert.equal(archiveCalled, false);
	assert.deepEqual(result, {
		ok: false,
		reason: 'missing-thread-id',
	});
	assert.deepEqual(events, [
		{ type: 'info', message: 'Archiving thread ...' },
		{ type: 'error', message: 'Missing thread id.', action: null },
	]);
});

test('moveThreadToLabel updates Gmail then removes the thread from the current list', async () => {
	const { threadList, shown } = createThreadList();
	const { events, messengerGetter } = createMessengerGetter();
	const appApi = {
		async moveThreadToLabel(threadId, labelId) {
			assert.equal(threadId, 'abc123');
			assert.equal(labelId, 'Label_2');
			return { ok: true, value: { addedLabelIds: ['Label_2'] } };
		},
	};
	const controller = createThreadActionController({
		isOffline: () => false,
		refuseWhileOffline: () => false,
		threadList,
		appApi,
		messengerGetter,
	});

	const result = await controller.moveThreadToLabel('abc123', 'Label_2', controller.seenInList('abc123'));

	assert.deepEqual(result, { ok: true });
	assert.deepEqual(shown(), without('abc123'));
	assert.deepEqual(stripActions(events), [
		{ type: 'info', message: 'Moving thread abc123 to label...' },
		{ type: 'success', message: 'Successfully moved thread abc123 to label.' },
	]);
});

test('moveThreadToLabel Undo removes exactly the labels the move reported adding', async () => {
	const { threadList } = createThreadList();
	const { events, messengerGetter } = createMessengerGetter();
	const undone = [];
	const appApi = {
		async moveThreadToLabel() { return { ok: true, value: { addedLabelIds: ['Label_2'] } }; },
		async unmoveThread(threadId, move) { undone.push([threadId, move]); return { ok: true, value: null }; },
	};
	const controller = createThreadActionController({ isOffline: () => false, refuseWhileOffline: () => false, appApi, messengerGetter, threadList });

	await controller.moveThreadToLabel('abc123', 'Label_2', controller.seenInList('abc123'));
	await events.findLast((event) => event.action).action.onClick();

	assert.deepEqual(undone, [['abc123', { addedLabelIds: ['Label_2'] }]]);
	assert.deepEqual(events.at(-1), { type: 'success', message: 'Moved thread abc123 back to inbox.', action: null });
});

test('openLabelPicker stores thread context before showing the modal', () => {
	const { threadList } = createThreadList();
	const calls = [];
	const controller = createThreadActionController({
		isOffline: () => false,
		refuseWhileOffline: () => false,
		threadList,
		appApi: {},
		messengerGetter: createMessengerGetter().messengerGetter,
	});

	const returnValue = controller.openLabelPicker({
		threadId: 'abc123',
		subject: 'Subject line',
		setThreadId(threadId) {
			calls.push(['threadId', threadId]);
		},
		setTitle(subject) {
			calls.push(['title', subject]);
		},
		show() {
			calls.push(['show']);
		},
	});

	assert.equal(returnValue, false);
	assert.deepEqual(calls, [
		['title', 'Subject line'],
		['threadId', 'abc123'],
		['show'],
	]);
});

test('markThreadAsSpam confirms the thread removal after the API call succeeds', async () => {
	const { threadList, shown } = createThreadList();
	const { events, messengerGetter } = createMessengerGetter();
	const appApi = {
		async markThreadAsSpam(threadId) {
			assert.equal(threadId, 'abc123');
			return { ok: true, value: null };
		},
	};
	const controller = createThreadActionController({
		isOffline: () => false,
		refuseWhileOffline: () => false,
		threadList,
		appApi,
		messengerGetter,
	});

	const result = await controller.markThreadAsSpam('abc123', controller.seenInList('abc123'));

	assert.deepEqual(result, { ok: true });
	assert.deepEqual(shown(), without('abc123'));
	assert.deepEqual(stripActions(events), [
		{ type: 'info', message: 'Reporting thread abc123 as spam...' },
		{ type: 'success', message: 'Successfully reported thread abc123 as spam.' },
	]);
	assert.equal(events.at(-1).action.label, 'Undo');
});

test('markThreadAsSpam reports a missing thread id without calling the API', async () => {
	const { threadList } = createThreadList();
	const { events, messengerGetter } = createMessengerGetter();
	let markSpamCalled = false;
	const controller = createThreadActionController({
		isOffline: () => false,
		refuseWhileOffline: () => false,
		threadList,
		appApi: {
			async markThreadAsSpam() {
				markSpamCalled = true;
			},
		},
		messengerGetter,
	});

	const result = await controller.markThreadAsSpam('', null);

	assert.equal(markSpamCalled, false);
	assert.deepEqual(result, { ok: false, reason: 'missing-thread-id' });
	assert.deepEqual(events, [
		{ type: 'info', message: 'Reporting thread  as spam...' },
		{ type: 'error', message: 'Missing thread id.', action: null },
	]);
});

test('markThreadAsSpam keeps the thread in the UI and reports the error when the API call fails', async () => {
	const { threadList, shown } = createThreadList();
	const { events, messengerGetter } = createMessengerGetter();
	const controller = createThreadActionController({
		isOffline: () => false,
		refuseWhileOffline: () => false,
		threadList,
		appApi: {
			async markThreadAsSpam() {
				return { ok: false, error: new Error('Gmail said no.') };
			},
		},
		messengerGetter,
	});

	const result = await controller.markThreadAsSpam('abc123', controller.seenInList('abc123'));

	assert.deepEqual(result, { ok: false, reason: 'request-failed' });
	assert.deepEqual(shown(), ALL_ROWS);
	assert.deepEqual(events, [
		{ type: 'info', message: 'Reporting thread abc123 as spam...' },
		{ type: 'error', message: 'Gmail said no.', action: null },
	]);
});

test('archiveThread keeps the thread in the UI and reports the error when the API call fails', async () => {
	const { threadList, shown } = createThreadList();
	const { events, messengerGetter } = createMessengerGetter();
	const controller = createThreadActionController({
		isOffline: () => false,
		refuseWhileOffline: () => false,
		threadList,
		appApi: {
			async archiveThread() {
				return { ok: false, error: new Error('Network unreachable.') };
			},
		},
		messengerGetter,
	});

	const result = await controller.archiveThread('abc123', controller.seenInList('abc123'));

	assert.deepEqual(result, { ok: false, reason: 'request-failed' });
	assert.deepEqual(shown(), ALL_ROWS);
	assert.deepEqual(events, [
		{ type: 'info', message: 'Archiving thread abc123...' },
		{ type: 'error', message: 'Network unreachable.', action: null },
	]);
});

test('deleteThread falls back to a generic message when the error carries none', async () => {
	const { threadList } = createThreadList();
	const { events, messengerGetter } = createMessengerGetter();
	const controller = createThreadActionController({
		isOffline: () => false,
		refuseWhileOffline: () => false,
		threadList,
		appApi: {
			async deleteThread() {
				return { ok: false, error: new Error('') };
			},
		},
		messengerGetter,
	});

	const result = await controller.deleteThread('abc123', controller.seenInList('abc123'));

	assert.deepEqual(result, { ok: false, reason: 'request-failed' });
	assert.deepEqual(events, [
		{ type: 'info', message: 'Deleting thread abc123...' },
		{ type: 'error', message: 'The request failed.', action: null },
	]);
});

test('archiveBundle keeps the bundle in the UI and reports the error when the API call fails', async () => {
	const { threadList, shown } = createThreadList();
	const { events, messengerGetter } = createMessengerGetter();
	const controller = createThreadActionController({
		isOffline: () => false,
		refuseWhileOffline: () => false,
		threadList,
		appApi: {
			async archiveBundle() {
				return { ok: false, error: new Error('Gmail rejected the batch.') };
			},
		},
		messengerGetter,
	});

	const result = await controller.archiveBundle('bundle-1');

	assert.deepEqual(result, { ok: false, reason: 'request-failed' });
	assert.deepEqual(shown(), ALL_ROWS);
	assert.deepEqual(events, [
		{ type: 'info', message: 'Archiving bundle bundle-1...' },
		{ type: 'error', message: 'Gmail rejected the batch.', action: null },
	]);
});

test('markThreadAsSpam reports a rejected request on the original messenger and keeps the thread', async () => {
	const { threadList, shown } = createThreadList();
	const { events, messengerGetter } = createMessengerGetter();
	const controller = createThreadActionController({
		isOffline: () => false,
		refuseWhileOffline: () => false,
		threadList,
		appApi: {
			async markThreadAsSpam() {
				throw new Error('Failed to fetch');
			},
		},
		messengerGetter,
	});

	const result = await controller.markThreadAsSpam('abc123', controller.seenInList('abc123'));

	assert.deepEqual(result, { ok: false, reason: 'request-failed' });
	assert.deepEqual(shown(), ALL_ROWS);
	assert.deepEqual(events, [
		{ type: 'info', message: 'Reporting thread abc123 as spam...' },
		{ type: 'error', message: 'Failed to fetch', action: null },
	]);
});

test('archiveBundle reports a rejected request on the original messenger and keeps the bundle', async () => {
	const { threadList, shown } = createThreadList();
	const { events, messengerGetter } = createMessengerGetter();
	const controller = createThreadActionController({
		isOffline: () => false,
		refuseWhileOffline: () => false,
		threadList,
		appApi: {
			async archiveBundle() {
				throw new Error('Failed to fetch');
			},
		},
		messengerGetter,
	});

	const result = await controller.archiveBundle('bundle-1');

	assert.deepEqual(result, { ok: false, reason: 'request-failed' });
	assert.deepEqual(shown(), ALL_ROWS);
	assert.deepEqual(events, [
		{ type: 'info', message: 'Archiving bundle bundle-1...' },
		{ type: 'error', message: 'Failed to fetch', action: null },
	]);
});

test('archiveThread describes a rejection that is not an Error', async () => {
	const { threadList } = createThreadList();
	const { events, messengerGetter } = createMessengerGetter();
	const controller = createThreadActionController({
		isOffline: () => false,
		refuseWhileOffline: () => false,
		threadList,
		appApi: {
			async archiveThread() {
				throw 'connection reset';
			},
		},
		messengerGetter,
	});

	const result = await controller.archiveThread('abc123', controller.seenInList('abc123'));

	assert.deepEqual(result, { ok: false, reason: 'request-failed' });
	assert.deepEqual(events, [
		{ type: 'info', message: 'Archiving thread abc123...' },
		{ type: 'error', message: 'connection reset', action: null },
	]);
});

test('clicking the Undo of an archived bundle replaces that announcement\'s action', async () => {
	const { threadList } = createThreadList();
	const events = [];
	let handleCount = 0;
	const messengerGetter = () => ({
		error() {},
		info(message) {
			const handle = ++handleCount;
			events.push({ handle, type: 'info', message, action: null });
			return {
				update({ type, message, action }) {
					events.push({ handle, type, message, action: action ?? null });
				},
			};
		},
	});
	const controller = createThreadActionController({
		isOffline: () => false,
		refuseWhileOffline: () => false,
		threadList,
		appApi: {
			async archiveBundle() { return { ok: true, value: { threadIds: ['t1', 't2'], skippedThreadIds: [], failedThreadIds: [], retryableThreadIds: [], alreadyOutThreadIds: [] } }; },
			async unarchiveThread() { return { ok: true, value: {} }; },
		},
		messengerGetter,
	});

	await controller.archiveBundle('bundle-1');
	const withUndo = events.filter(e => e.action !== null);
	assert.equal(withUndo.length, 1);
	const original = withUndo[0];
	await original.action.onClick();

	const latestOnOriginal = events.filter(e => e.handle === original.handle).at(-1);
	assert.equal(latestOnOriginal.action, null);
	assert.equal(handleCount, 1);
});

test('"No reply needed" removes the row only for a thread outside the inbox, and Undo turns tracking back on', async () => {
	const { threadList, shown } = createThreadList();
	const { events, messengerGetter } = createMessengerGetter();
	const calls = [];
	const appApi = {
		async markNoReplyNeeded(threadId) { calls.push(['mark', threadId]); return { ok: true, value: null }; },
		async unmarkNoReplyNeeded(threadId) { calls.push(['unmark', threadId]); return { ok: true, value: null }; },
	};
	const controller = createThreadActionController({ isOffline: () => false, refuseWhileOffline: () => false, appApi, messengerGetter, threadList });

	await controller.markNoReplyNeeded({ threadId: 'inbox1' });
	// Still in the inbox, so only no longer awaiting a reply.
	assert.deepEqual(shown(), ALL_ROWS);
	await controller.markNoReplyNeeded({ threadId: 'sent1' });
	assert.deepEqual(shown(), without('sent1'));

	const undo = events.findLast((event) => event.action).action;
	await undo.onClick();
	assert.deepEqual(shown(), ALL_ROWS);
	assert.deepEqual(calls, [['mark', 'inbox1'], ['mark', 'sent1'], ['unmark', 'sent1']]);
	assert.equal(events.at(-1).type, 'success');
});

test('"Not a real reply" Undo makes the same messages count again', async () => {
	const { threadList } = createThreadList();
	const { events, messengerGetter } = createMessengerGetter();
	const undone = [];
	const appApi = {
		async markNotARealReply() { return { ok: true, value: { messageIds: ['r1', 'r2'] } }; },
		async unmarkNotARealReply(threadId, messageIds) { undone.push([threadId, messageIds]); return { ok: true, value: null }; },
	};
	const controller = createThreadActionController({ isOffline: () => false, refuseWhileOffline: () => false, appApi, messengerGetter, threadList, forgetThreadData: () => {} });

	await controller.markNotARealReply('abc123', ['r1']);
	await events.findLast((event) => event.action).action.onClick();

	assert.deepEqual(undone, [['abc123', ['r1', 'r2']]]);
});

test('a failed "No reply needed" is reported on its own announcement', async () => {
	const { threadList, shown } = createThreadList();
	const { events, messengerGetter } = createMessengerGetter();
	const appApi = { async markNoReplyNeeded() { return { ok: false, error: new Error('This thread is not awaiting a reply.') }; } };
	const controller = createThreadActionController({ isOffline: () => false, refuseWhileOffline: () => false, appApi, messengerGetter, threadList });

	const result = await controller.markNoReplyNeeded({ threadId: 'abc123' });

	assert.equal(result.ok, false);
	assert.deepEqual(stripActions(events).at(-1), { type: 'error', message: 'This thread is not awaiting a reply.' });
});

function undoOf(events) {
	return events.findLast((event) => event.action).action;
}

test('Undo of a deletion shows the thread at once, even after a newer mailbox dropped it', async () => {
	const { threadList, shown, refetchWithout } = createThreadList();
	const { events, messengerGetter } = createMessengerGetter();
	const shownDuringUndo = [];
	const controller = createThreadActionController({
		isOffline: () => false,
		refuseWhileOffline: () => false,
		threadList,
		messengerGetter,
		appApi: {
			async deleteThread() { return { ok: true, value: null }; },
			async untrashThread() { shownDuringUndo.push(shown()); return { ok: true, value: null }; },
		},
	});

	await controller.deleteThread('abc123', controller.seenInList('abc123'));
	refetchWithout('abc123');
	await undoOf(events).onClick();

	assert.deepEqual(shownDuringUndo, [ALL_ROWS]);
	assert.deepEqual(shown(), ALL_ROWS);
});

test('a failed Undo takes the thread out of the list again', async () => {
	const { threadList, shown } = createThreadList();
	const { events, messengerGetter } = createMessengerGetter();
	const controller = createThreadActionController({
		isOffline: () => false,
		refuseWhileOffline: () => false,
		threadList,
		messengerGetter,
		appApi: {
			async archiveThread() { return { ok: true, value: null }; },
			async unarchiveThread() { return { ok: false, error: new Error('Gmail is down.') }; },
		},
	});

	await controller.archiveThread('abc123', controller.seenInList('abc123'));
	await undoOf(events).onClick();

	assert.deepEqual(shown(), without('abc123'));
	assert.deepEqual(events.at(-1), { type: 'error', message: 'Gmail is down.', action: null });
});

test('a bundle Undo that fails part way keeps only the threads it restored', async () => {
	const { threadList, shown } = createThreadList();
	const { events, messengerGetter } = createMessengerGetter();
	const controller = createThreadActionController({
		isOffline: () => false,
		refuseWhileOffline: () => false,
		threadList,
		messengerGetter,
		appApi: {
			async archiveBundle() { return { ok: true, value: { threadIds: ['t1', 't2'], skippedThreadIds: [], failedThreadIds: [], retryableThreadIds: [], alreadyOutThreadIds: [] } }; },
			async unarchiveThread(threadId) {
				return threadId === 't1' ? { ok: true, value: null } : { ok: false, error: new Error('no') };
			},
		},
	});

	await controller.archiveBundle('bundle-1');
	await undoOf(events).onClick();

	assert.deepEqual(shown(), ['abc123', 'inbox1', 'sent1', 't1']);
	assert.deepEqual(events.at(-1), { type: 'error', message: 'Undo failed for thread t2.', action: null });
});

/** A controller over the loaded list, whose API answers as `appApi` says; records each refetch it asks for. */
function createController(appApi) {
	const list = createThreadList();
	const { events, messengerGetter } = createMessengerGetter();
	const refetches = [];
	const controller = createThreadActionController({
		isOffline: () => false,
		refuseWhileOffline: () => false,
		appApi,
		messengerGetter,
		threadList: list.threadList,
		refreshThreadList: () => refetches.push(list.shown()),
	});
	return { ...list, controller, events, refetches };
}

const OK = { ok: true, value: null };
const failure = (message) => ({ ok: false, error: new Error(message) });

test('setStarred stars or unstars, refetches and says so', async () => {
	const calls = [];
	const { controller, threadList, events, refetches } = createController({
		async starThread(threadId) { calls.push(['star', threadId]); return OK; },
		async unstarThread(threadId) { calls.push(['unstar', threadId]); return OK; },
	});
	const isStarred = () => threadList.mailbox().threads.find((one) => one.threadId === 'abc123').labelIds.includes('STARRED');

	await controller.setStarred({ threadId: 'abc123', starred: true });
	assert.equal(isStarred(), true);
	await controller.setStarred({ threadId: 'abc123', starred: false });
	assert.equal(isStarred(), false);

	assert.deepEqual(calls, [['star', 'abc123'], ['unstar', 'abc123']]);
	assert.equal(refetches.length, 2);
	assert.deepEqual(stripActions(events), [
		{ type: 'info', message: 'Starring thread abc123...' },
		{ type: 'success', message: 'Thread starred.' },
		{ type: 'info', message: 'Unstarring thread abc123...' },
		{ type: 'success', message: 'Thread unstarred.' },
	]);
});

test('setStarred reports a failure on its own announcement, without refetching', async () => {
	const { controller, events, refetches } = createController({ async starThread() { return failure(''); } });

	const result = await controller.setStarred({ threadId: 'abc123', starred: true });

	assert.equal(result.ok, false);
	assert.deepEqual(refetches, []);
	assert.deepEqual(stripActions(events), [
		{ type: 'info', message: 'Starring thread abc123...' },
		{ type: 'error', message: 'Failed to star thread.' },
	]);
});

test('createBundle bundles the threads under a new id and refetches', async () => {
	const created = [];
	const { controller, shown, events, refetches } = createController({
		async createBundle(bundleId, threadIds) { created.push({ bundleId, threadIds }); return OK; },
	});

	await controller.createBundle(['abc123', 'inbox1']);

	assert.deepEqual(created.map((one) => one.threadIds), [['abc123', 'inbox1']]);
	assert.deepEqual(shown(), ['bundle-1', created[0].bundleId, 'sent1'].toSorted());
	assert.equal(refetches.length, 1);
	assert.deepEqual(events, []);
});

test('editBundle changes the members and refetches', async () => {
	const edits = [];
	const { controller, threadList, events, refetches } = createController({
		async updateBundle(...args) { edits.push(args); return OK; },
	});

	await controller.editBundle('bundle-1', ['t1', 't2', 'abc123'], []);

	assert.deepEqual(edits, [['bundle-1', ['t1', 't2', 'abc123'], []]]);
	assert.deepEqual(threadList.mailbox().bundles.map((one) => one.threadIds), [['t1', 't2', 'abc123']]);
	assert.equal(refetches.length, 1);
	assert.deepEqual(events, []);
});

test('a failed bundle create or edit is reported, and changes nothing', async (t) => {
	t.mock.method(console, 'error', () => {});
	const { controller, shown, events, refetches } = createController({
		async createBundle() { return failure('Already in a bundle.'); },
		async updateBundle() { throw new Error('Failed to fetch'); },
	});

	await controller.createBundle(['abc123', 'inbox1']);
	await controller.editBundle('bundle-1', ['t1', 'abc123'], []);

	assert.deepEqual(shown(), ALL_ROWS);
	assert.deepEqual(refetches, []);
	assert.deepEqual(events, [
		{ type: 'error', message: 'Already in a bundle.' },
		{ type: 'error', message: 'Failed to fetch' },
	]);
});

test('ungroupBundle dissolves the bundle, refetches and says so', async () => {
	const deleted = [];
	const { controller, shown, events, refetches } = createController({
		async deleteBundle(bundleId) { deleted.push(bundleId); return OK; },
	});

	await controller.ungroupBundle('bundle-1');

	assert.deepEqual(deleted, ['bundle-1']);
	assert.deepEqual(shown(), ['abc123', 'inbox1', 'sent1', 't1', 't2']);
	assert.equal(refetches.length, 1);
	assert.deepEqual(events, [
		{ type: 'info', message: 'Ungrouping bundle bundle-1...' },
		{ type: 'success', message: 'Bundle ungrouped.', action: null },
	]);
});

test('a failed ungroup keeps the bundle and reports it on its own announcement', async () => {
	const { controller, shown, events, refetches } = createController({ async deleteBundle() { return failure(''); } });

	await controller.ungroupBundle('bundle-1');

	assert.deepEqual(shown(), ALL_ROWS);
	assert.deepEqual(refetches, []);
	assert.deepEqual(stripActions(events).at(-1), { type: 'error', message: 'Failed to ungroup bundle.' });
});

test('the thread\'s downloaded copy is dropped once a reply is marked not real, and once that is undone', async () => {
	const { events, messengerGetter } = createMessengerGetter();
	const { threadList } = createThreadList();
	const forgotten = [];
	const appApi = {
		async markNotARealReply() { return { ok: true, value: { messageIds: ['r1'] } }; },
		async unmarkNotARealReply() { return OK; },
	};
	const controller = createThreadActionController({
		isOffline: () => false,
		refuseWhileOffline: () => false,
		appApi, messengerGetter, threadList, forgetThreadData: (threadId) => forgotten.push(threadId),
	});

	await controller.markNotARealReply('abc123', ['r1']);
	assert.deepEqual(forgotten, ['abc123']);
	await undoOf(events).onClick();

	assert.deepEqual(forgotten, ['abc123', 'abc123']);
});

test('the downloaded copy is kept when marking a reply as not real fails', async () => {
	const { messengerGetter } = createMessengerGetter();
	const { threadList } = createThreadList();
	const appApi = { async markNotARealReply() { return failure('nope'); } };
	const controller = createThreadActionController({
		isOffline: () => false,
		refuseWhileOffline: () => false,
		appApi, messengerGetter, threadList, forgetThreadData: () => assert.fail('nothing changed'),
	});

	const result = await controller.markNotARealReply('abc123', ['r1']);

	assert.equal(result.ok, false);
});
