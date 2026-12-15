import test from 'node:test';
import assert from 'node:assert/strict';

import {
	createThreadActionController,
	filterSelectableLabels,
} from '../src/frontend/thread_action_controller.js';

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

function createRemovalTracker() {
	const outcomes = [];
	return {
		get confirmed() {
			return outcomes.filter((outcome) => outcome.ok).map((outcome) => outcome.target);
		},
		get failed() {
			return outcomes.filter((outcome) => !outcome.ok).map((outcome) => outcome.target);
		},
		hooks: {
			async withRemoval(target, request) {
				const result = await request();
				outcomes.push({ target, ok: result.ok });
				return result;
			},
		},
	};
}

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
	const removals = createRemovalTracker();
	const { events, messengerGetter } = createMessengerGetter();
	const appApi = {
		async deleteThread(threadId) {
			assert.equal(threadId, 'abc123');
			return { ok: true, value: null };
		},
	};
	const controller = createThreadActionController({
		appApi,
		messengerGetter,
		...removals.hooks,
	});

	const result = await controller.deleteThread('abc123');

	assert.deepEqual(result, { ok: true });
	assert.deepEqual(removals.confirmed, [{ kind: 'thread', threadId: 'abc123' }]);
	assert.deepEqual(removals.failed, []);
	assert.deepEqual(stripActions(events), [
		{ type: 'info', message: 'Deleting thread abc123...' },
		{ type: 'success', message: 'Successfully deleted message abc123' },
	]);
	assert.equal(events.at(-1).action.label, 'Undo');
});

test('archiveThread reports a missing thread id without calling the API', async () => {
	const { events, messengerGetter } = createMessengerGetter();
	let archiveCalled = false;
	const controller = createThreadActionController({
		appApi: {
			async archiveThread() {
				archiveCalled = true;
			},
		},
		messengerGetter,
	});

	const result = await controller.archiveThread('');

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
	const removals = createRemovalTracker();
	const { events, messengerGetter } = createMessengerGetter();
	const appApi = {
		async moveThreadToLabel(threadId, labelId) {
			assert.equal(threadId, 'abc123');
			assert.equal(labelId, 'Label_2');
			return { ok: true, value: { addedLabelIds: ['Label_2'] } };
		},
	};
	const controller = createThreadActionController({
		appApi,
		messengerGetter,
		...removals.hooks,
	});

	const result = await controller.moveThreadToLabel('abc123', 'Label_2');

	assert.deepEqual(result, { ok: true });
	assert.deepEqual(removals.confirmed, [{ kind: 'thread', threadId: 'abc123' }]);
	assert.deepEqual(removals.failed, []);
	assert.deepEqual(stripActions(events), [
		{ type: 'info', message: 'Moving thread abc123 to label...' },
		{ type: 'success', message: 'Successfully moved thread abc123 to label.' },
	]);
});

test('moveThreadToLabel Undo removes exactly the labels the move reported adding', async () => {
	const { events, messengerGetter } = createMessengerGetter();
	const undone = [];
	const appApi = {
		async moveThreadToLabel() { return { ok: true, value: { addedLabelIds: ['Label_2'] } }; },
		async unmoveThread(threadId, move) { undone.push([threadId, move]); return { ok: true, value: null }; },
	};
	const controller = createThreadActionController({ appApi, messengerGetter });

	await controller.moveThreadToLabel('abc123', 'Label_2');
	await events.findLast((event) => event.action).action.onClick();

	assert.deepEqual(undone, [['abc123', { addedLabelIds: ['Label_2'] }]]);
	assert.deepEqual(events.at(-1), { type: 'success', message: 'Moved thread abc123 back to inbox.', action: null });
});

test('openLabelPicker stores thread context before showing the modal', () => {
	const calls = [];
	const controller = createThreadActionController({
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
	const removals = createRemovalTracker();
	const { events, messengerGetter } = createMessengerGetter();
	const appApi = {
		async markThreadAsSpam(threadId) {
			assert.equal(threadId, 'abc123');
			return { ok: true, value: null };
		},
	};
	const controller = createThreadActionController({
		appApi,
		messengerGetter,
		...removals.hooks,
	});

	const result = await controller.markThreadAsSpam('abc123');

	assert.deepEqual(result, { ok: true });
	assert.deepEqual(removals.confirmed, [{ kind: 'thread', threadId: 'abc123' }]);
	assert.deepEqual(removals.failed, []);
	assert.deepEqual(stripActions(events), [
		{ type: 'info', message: 'Reporting thread abc123 as spam...' },
		{ type: 'success', message: 'Successfully reported thread abc123 as spam.' },
	]);
	assert.equal(events.at(-1).action.label, 'Undo');
});

test('markThreadAsSpam reports a missing thread id without calling the API', async () => {
	const { events, messengerGetter } = createMessengerGetter();
	let markSpamCalled = false;
	const controller = createThreadActionController({
		appApi: {
			async markThreadAsSpam() {
				markSpamCalled = true;
			},
		},
		messengerGetter,
	});

	const result = await controller.markThreadAsSpam('');

	assert.equal(markSpamCalled, false);
	assert.deepEqual(result, { ok: false, reason: 'missing-thread-id' });
	assert.deepEqual(events, [
		{ type: 'info', message: 'Reporting thread  as spam...' },
		{ type: 'error', message: 'Missing thread id.', action: null },
	]);
});

test('markThreadAsSpam keeps the thread in the UI and reports the error when the API call fails', async () => {
	const removals = createRemovalTracker();
	const { events, messengerGetter } = createMessengerGetter();
	const controller = createThreadActionController({
		appApi: {
			async markThreadAsSpam() {
				return { ok: false, error: new Error('Gmail said no.') };
			},
		},
		messengerGetter,
		...removals.hooks,
	});

	const result = await controller.markThreadAsSpam('abc123');

	assert.deepEqual(result, { ok: false, reason: 'request-failed' });
	assert.deepEqual(removals.confirmed, []);
	assert.deepEqual(removals.failed, [{ kind: 'thread', threadId: 'abc123' }]);
	assert.deepEqual(events, [
		{ type: 'info', message: 'Reporting thread abc123 as spam...' },
		{ type: 'error', message: 'Gmail said no.', action: null },
	]);
});

test('archiveThread keeps the thread in the UI and reports the error when the API call fails', async () => {
	const removals = createRemovalTracker();
	const { events, messengerGetter } = createMessengerGetter();
	const controller = createThreadActionController({
		appApi: {
			async archiveThread() {
				return { ok: false, error: new Error('Network unreachable.') };
			},
		},
		messengerGetter,
		...removals.hooks,
	});

	const result = await controller.archiveThread('abc123');

	assert.deepEqual(result, { ok: false, reason: 'request-failed' });
	assert.deepEqual(removals.confirmed, []);
	assert.deepEqual(removals.failed, [{ kind: 'thread', threadId: 'abc123' }]);
	assert.deepEqual(events, [
		{ type: 'info', message: 'Archiving thread abc123...' },
		{ type: 'error', message: 'Network unreachable.', action: null },
	]);
});

test('deleteThread falls back to a generic message when the error carries none', async () => {
	const { events, messengerGetter } = createMessengerGetter();
	const controller = createThreadActionController({
		appApi: {
			async deleteThread() {
				return { ok: false, error: new Error('') };
			},
		},
		messengerGetter,
	});

	const result = await controller.deleteThread('abc123');

	assert.deepEqual(result, { ok: false, reason: 'request-failed' });
	assert.deepEqual(events, [
		{ type: 'info', message: 'Deleting thread abc123...' },
		{ type: 'error', message: 'The request failed.', action: null },
	]);
});

test('archiveBundle keeps the bundle in the UI and reports the error when the API call fails', async () => {
	const removals = createRemovalTracker();
	const { events, messengerGetter } = createMessengerGetter();
	const controller = createThreadActionController({
		appApi: {
			async archiveBundle() {
				return { ok: false, error: new Error('Gmail rejected the batch.') };
			},
		},
		messengerGetter,
		...removals.hooks,
	});

	const result = await controller.archiveBundle('bundle-1');

	assert.deepEqual(result, { ok: false, reason: 'request-failed' });
	assert.deepEqual(removals.confirmed, []);
	assert.deepEqual(removals.failed, [{ kind: 'bundle', bundleId: 'bundle-1' }]);
	assert.deepEqual(events, [
		{ type: 'info', message: 'Archiving bundle bundle-1...' },
		{ type: 'error', message: 'Gmail rejected the batch.', action: null },
	]);
});

test('markThreadAsSpam reports a rejected request on the original messenger and keeps the thread', async () => {
	const removals = createRemovalTracker();
	const { events, messengerGetter } = createMessengerGetter();
	const controller = createThreadActionController({
		appApi: {
			async markThreadAsSpam() {
				throw new Error('Failed to fetch');
			},
		},
		messengerGetter,
		...removals.hooks,
	});

	const result = await controller.markThreadAsSpam('abc123');

	assert.deepEqual(result, { ok: false, reason: 'request-failed' });
	assert.deepEqual(removals.confirmed, []);
	assert.deepEqual(removals.failed, [{ kind: 'thread', threadId: 'abc123' }]);
	assert.deepEqual(events, [
		{ type: 'info', message: 'Reporting thread abc123 as spam...' },
		{ type: 'error', message: 'Failed to fetch', action: null },
	]);
});

test('archiveBundle reports a rejected request on the original messenger and keeps the bundle', async () => {
	const removals = createRemovalTracker();
	const { events, messengerGetter } = createMessengerGetter();
	const controller = createThreadActionController({
		appApi: {
			async archiveBundle() {
				throw new Error('Failed to fetch');
			},
		},
		messengerGetter,
		...removals.hooks,
	});

	const result = await controller.archiveBundle('bundle-1');

	assert.deepEqual(result, { ok: false, reason: 'request-failed' });
	assert.deepEqual(removals.confirmed, []);
	assert.deepEqual(removals.failed, [{ kind: 'bundle', bundleId: 'bundle-1' }]);
	assert.deepEqual(events, [
		{ type: 'info', message: 'Archiving bundle bundle-1...' },
		{ type: 'error', message: 'Failed to fetch', action: null },
	]);
});

test('archiveThread describes a rejection that is not an Error', async () => {
	const { events, messengerGetter } = createMessengerGetter();
	const controller = createThreadActionController({
		appApi: {
			async archiveThread() {
				throw 'connection reset';
			},
		},
		messengerGetter,
	});

	const result = await controller.archiveThread('abc123');

	assert.deepEqual(result, { ok: false, reason: 'request-failed' });
	assert.deepEqual(events, [
		{ type: 'info', message: 'Archiving thread abc123...' },
		{ type: 'error', message: 'connection reset', action: null },
	]);
});

test('clicking the Undo of an archived bundle replaces that announcement\'s action', async () => {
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
		appApi: {
			async archiveBundle() { return { ok: true, value: { threadIds: ['t1', 't2'] } }; },
			async unarchiveThread() { return { ok: true, value: {} }; },
		},
		messengerGetter,
		...createRemovalTracker().hooks,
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
	const removals = createRemovalTracker();
	const { events, messengerGetter } = createMessengerGetter();
	const calls = [];
	const appApi = {
		async markNoReplyNeeded(threadId) { calls.push(['mark', threadId]); return { ok: true, value: null }; },
		async unmarkNoReplyNeeded(threadId) { calls.push(['unmark', threadId]); return { ok: true, value: null }; },
	};
	const controller = createThreadActionController({ appApi, messengerGetter, ...removals.hooks });

	await controller.markNoReplyNeeded({ threadId: 'inbox1', inInbox: true });
	await controller.markNoReplyNeeded({ threadId: 'sent1', inInbox: false });
	assert.deepEqual(removals.confirmed, [{ kind: 'thread', threadId: 'sent1' }]);

	const undo = events.findLast((event) => event.action).action;
	await undo.onClick();
	assert.deepEqual(calls, [['mark', 'inbox1'], ['mark', 'sent1'], ['unmark', 'sent1']]);
	assert.equal(events.at(-1).type, 'success');
});

test('"Not a real reply" Undo makes the same messages count again', async () => {
	const { events, messengerGetter } = createMessengerGetter();
	const undone = [];
	const appApi = {
		async markNotARealReply() { return { ok: true, value: { messageIds: ['r1', 'r2'] } }; },
		async unmarkNotARealReply(threadId, messageIds) { undone.push([threadId, messageIds]); return { ok: true, value: null }; },
	};
	const controller = createThreadActionController({ appApi, messengerGetter });

	await controller.markNotARealReply('abc123');
	await events.findLast((event) => event.action).action.onClick();

	assert.deepEqual(undone, [['abc123', ['r1', 'r2']]]);
});

test('a failed "No reply needed" is reported on its own announcement', async () => {
	const { events, messengerGetter } = createMessengerGetter();
	const appApi = { async markNoReplyNeeded() { return { ok: false, error: new Error('This thread is not awaiting a reply.') }; } };
	const controller = createThreadActionController({ appApi, messengerGetter });

	const result = await controller.markNoReplyNeeded({ threadId: 'abc123', inInbox: true });

	assert.equal(result.ok, false);
	assert.deepEqual(stripActions(events).at(-1), { type: 'error', message: 'This thread is not awaiting a reply.' });
});
