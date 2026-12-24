import test from 'node:test';
import assert from 'node:assert/strict';

import { leavingRowProps } from '../src/frontend/thread_list_island.js';
import { FACTS, flush, queueHarness, refused } from './support/queue_harness.js';
import { bundle, mailbox, NOW, thread } from './support/mailbox_fixtures.js';

const quiet = (t) => ['error', 'warn', 'info'].forEach((level) => t.mock.method(console, level, () => {}));
const archive = (app, id) => app.actions.archiveThread(id, app.seen(id));
const undoLast = (app) => app.announcements.findLast((one) => one.action).action.onClick();
const started = (app) => app.announcements.filter((one) => one.type === 'info' && one.handle === undefined).length;

test('a row that is animating out takes no input', () => {
	const calls = [];
	const event = { preventDefault: () => calls.push('default'), stopPropagation: () => calls.push('propagation') };

	const props = leavingRowProps(true);
	props.onClickCapture(event);

	assert.equal(props.inert, true);
	assert.deepEqual(calls, ['default', 'propagation']);
	assert.deepEqual(leavingRowProps(false), {});
});

for (const offline of [false, true]) {
	test(`${offline ? 'offline' : 'online'}, tapping Archive again does nothing more, and one Undo brings the thread back`, async (t) => {
		quiet(t);
		const app = queueHarness({ offline });
		const seen = app.seen('a');

		const results = await Promise.all([1, 2, 3].map(() => app.actions.archiveThread('a', seen)));
		await flush();

		assert.deepEqual(results, [{ ok: true }, { ok: true }, { ok: true }]);
		assert.equal(started(app), 1);
		assert.equal(app.calls.length, offline ? 0 : 1);
		assert.equal(app.queue.waitingCount(), offline ? 1 : 0);
		await undoLast(app);
		await flush();
		assert.equal(app.shown().includes('a'), true);
	});
}

test('a thread that came back can be archived again', async (t) => {
	quiet(t);
	const app = queueHarness();
	await archive(app, 'a');
	await undoLast(app);
	await flush();

	await archive(app, 'a');
	await flush();
	// A new reply brought it back, though the sent record lingers.
	app.receive(mailbox([thread('a', { messageIds: ['m-a', 'new'], lastUpdated: NOW })]));
	await archive(app, 'a');
	await flush();

	assert.deepEqual(app.names(), ['archiveThread', 'unarchiveThread', 'archiveThread', 'archiveThread']);
});

test('a refused archive can be tried again', async (t) => {
	quiet(t);
	const app = queueHarness();
	app.app.respond = () => refused(409, 'Not archived: a new message arrived in this thread.', 'UNSEEN_MESSAGES');
	await archive(app, 'a');

	await archive(app, 'a');

	assert.equal(app.calls.length, 2);
});

test('an archived thread still awaiting a reply can be deleted', async (t) => {
	quiet(t);
	const app = queueHarness({ facts: mailbox([thread('a', { followUp: { kind: 'waiting', raiseAt: NOW - 1, hiddenUntilRaised: false } })]) });
	await archive(app, 'a');

	await app.actions.deleteThread('a', app.seen('a'));

	assert.deepEqual(app.names(), ['archiveThread', 'deleteThread']);
});

for (const [name, act, request] of [
	['Archive all', (app) => app.actions.archiveBundle('g'), 'archiveBundle'],
	['Ungroup', (app) => app.actions.ungroupBundle('g'), 'deleteBundle'],
	['No reply needed', (app) => app.actions.markNoReplyNeeded({ threadId: 'a' }), 'markNoReplyNeeded'],
	['Not a real reply', (app) => app.actions.markNotARealReply('a', ['m-a'], app.seen('a')), 'markNotARealReply'],
]) {
	test(`tapping ${name} twice queues it once`, async (t) => {
		quiet(t);
		const followUp = name === 'Not a real reply'
			? { kind: 'replied', raiseAt: NOW + 1, hiddenUntilRaisedIfNotReal: false }
			: { kind: 'waiting', raiseAt: NOW - 1, hiddenUntilRaised: false };
		const facts = mailbox([thread('a', { followUp }), thread('t1'), thread('t2')], { bundles: [bundle('g', ['t1', 't2'])] });
		const app = queueHarness({ facts });

		const [first, second] = await Promise.all([act(app), act(app)]);
		await flush();

		assert.deepEqual(second, first);
		assert.deepEqual(app.names(), [request]);
		assert.equal(app.announcements.filter((one) => one.type === 'error').length, 0);
	});
}

test('offline, star then unstar are both kept', async (t) => {
	quiet(t);
	const app = queueHarness({ offline: true, facts: FACTS });

	await app.actions.setStarred({ threadId: 'a', starred: true });
	await app.actions.setStarred({ threadId: 'a', starred: false });

	assert.equal(app.queue.waitingCount(), 2);
});

async function reconnectWithRefusals(t, refusedIds) {
	quiet(t);
	const app = queueHarness({ offline: true });
	for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) {
		await archive(app, id);
	}
	app.app.respond = (name, [id]) => (refusedIds.includes(id) ? refused(409, 'Not changed: a new message arrived in this thread.', 'UNSEEN_MESSAGES') : undefined);
	app.app.offline = false;
	app.queue.resume();
	await flush();
	return app;
}

test('the summary of what was sent says what was not', async (t) => {
	const app = await reconnectWithRefusals(t, ['b', 'c']);

	assert.equal(app.last().type, 'error');
	assert.equal(app.last().message, 'Sent 4 changes. Not sent: Archive "Subject b". Not changed: a new message arrived in this thread. Not sent: Archive "Subject c". Not changed: a new message arrived in this thread.');
});

test('a summary with many failures names the first three', async (t) => {
	const app = await reconnectWithRefusals(t, ['a', 'b', 'c', 'd', 'e']);

	assert.match(app.last().message, /^Sent 1 change\..*Subject c.*And 2 more not sent\.$/);
	assert.doesNotMatch(app.last().message, /Subject d/);
});

test('undoing a change elsewhere replaces its announcement’s Undo button', async (t) => {
	quiet(t);
	const app = queueHarness({ offline: true });
	await archive(app, 'a');
	const offered = app.announcements.findLast((one) => one.action);
	const [change] = app.queue.waiting();

	await app.actions.undoWaiting(change.id, change.operation);

	const latest = app.announcements.findLast((one) => one.handle === offered.handle);
	assert.deepEqual([latest.message, latest.action], ['Undone.', null]);
	assert.match(app.last().message, /^Undone\./);
});
