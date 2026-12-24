import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { createWaitingChanges, focusTarget, REFRESH_DELAY_MS, REPEAT_TAP_MS } from '../src/frontend/waiting_changes.js';
import { WaitingChangesList } from '../src/frontend/waiting_changes_island.js';
import { flush, queueHarness, refused } from './support/queue_harness.js';

const quiet = (t) => ['error', 'warn', 'info'].forEach((level) => t.mock.method(console, level, () => {}));

/** The dialog's store over a real queue, showing into dialog.rows. */
function dialogOver(app) {
	const dialog = { rows: null };
	const store = createWaitingChanges({
		queue: app.queue,
		undo: app.actions.undoWaiting,
		now: () => app.app.now,
		setTimer: (callback, delayMs) => {
			const timer = { callback, at: app.app.now + delayMs };
			app.app.timers = [...app.app.timers, timer];
			return () => { app.app.timers = app.app.timers.filter((other) => other !== timer); };
		},
		show: (rows) => { dialog.rows = rows; },
	});
	const described = () => dialog.rows.map((row) => row.description);
	const row = (description) => dialog.rows.find((one) => one.description === description);
	return { store, dialog, described, row };
}

const archive = (app, id) => app.actions.archiveThread(id, app.seen(id));
const html = (rows) => renderToStaticMarkup(createElement(WaitingChangesList, { rows, onUndo() {} }));

test('the changes are listed newest first, with no error for being offline', async (t) => {
	quiet(t);
	const app = queueHarness({ offline: true });
	await archive(app, 'a');
	app.app.now += 1000;
	await archive(app, 'b');
	const { store, described, dialog } = dialogOver(app);

	store.open();

	assert.deepEqual(described(), ['Archive "Subject b"', 'Archive "Subject a"']);
	assert.deepEqual(dialog.rows.map((row) => row.problem), [null, null]);
	const markup = html(dialog.rows);
	assert.ok(markup.indexOf('Subject b') < markup.indexOf('Subject a'));
	assert.match(markup, /Undo<\/button>/);
});

test('a change that keeps failing says how often', async (t) => {
	quiet(t);
	const app = queueHarness();
	app.app.respond = () => refused(500, 'Internal Server Error');
	await archive(app, 'a');
	const { store, dialog } = dialogOver(app);
	store.open();
	assert.match(dialog.rows[0].problem, /^Failed once, will be tried again\./);

	await app.elapse(10 * 60_000);
	await app.elapse(10 * 60_000);
	await app.elapse(REFRESH_DELAY_MS);

	assert.match(dialog.rows[0].problem, /^Failed 3 times, will be tried again\./);
});

test('an expired sign-in is said in the row', async (t) => {
	quiet(t);
	const app = queueHarness();
	await app.queue.load();
	app.app.account = { ...app.app.account, status: 'expired' };
	await archive(app, 'a');
	const { store, dialog } = dialogOver(app);

	store.open();

	assert.equal(dialog.rows[0].problem, 'Waiting for you to sign in to Google again.');
});

test('the list follows what is sent, and ends up saying nothing is waiting', async (t) => {
	quiet(t);
	const app = queueHarness({ offline: true });
	await archive(app, 'a');
	const { store, dialog } = dialogOver(app);
	store.open();
	assert.equal(dialog.rows.length, 1);

	app.app.offline = false;
	app.queue.resume();
	await flush();
	await app.elapse(REFRESH_DELAY_MS);

	assert.deepEqual(dialog.rows.map((row) => [row.description, row.done]), [['Archive "Subject a"', 'Sent']]);
	assert.match(html(dialog.rows), /Sent<\/div>/);
	assert.match(html(dialog.rows), /disabled=""/);
	store.close();
	store.open();
	assert.deepEqual(dialog.rows, []);
	assert.match(html(dialog.rows), /Nothing is waiting\./);
});

test('rows that are sent or fail keep their places, and have no usable Undo', async (t) => {
	quiet(t);
	const app = queueHarness({ offline: true });
	for (const id of ['a', 'b', 'c']) {
		await archive(app, id);
		app.app.now += 1000;
	}
	const { store, dialog, described } = dialogOver(app);
	store.open();
	const before = described();
	app.app.respond = (name, [id]) => (id === 'b' ? refused(404, 'That thread is gone.') : id === 'c' ? new Promise(() => {}) : undefined);

	app.app.offline = false;
	app.queue.resume();
	await flush();
	await app.elapse(REFRESH_DELAY_MS);

	assert.deepEqual(described(), before);
	assert.deepEqual(dialog.rows.map((row) => row.done), [null, 'Not sent: That thread is gone.', 'Sent']);
	const calls = app.calls.length;
	store.undo(dialog.rows[2].id);
	await flush();
	assert.equal(app.calls.length, calls);
});

test('a closed dialog is no longer updated', async (t) => {
	quiet(t);
	const app = queueHarness({ offline: true });
	const { store, dialog } = dialogOver(app);
	store.open();
	store.close();

	await archive(app, 'a');
	await app.elapse(REFRESH_DELAY_MS);

	assert.deepEqual(dialog.rows, []);
});

test('Undo says first what else goes with it, then removes the rows and announces it', async (t) => {
	quiet(t);
	const app = queueHarness({ offline: true });
	await app.actions.createBundle(['a', 'b']);
	const [{ operation }] = app.queue.waiting();
	app.app.now += 1000;
	await app.actions.ungroupBundle(operation.bundleId);
	const { store, row, dialog } = dialogOver(app);
	store.open();
	assert.deepEqual(row('Bundle 2 threads').undo, { kind: 'available', alsoUndoes: 'Also undoes: Ungroup a bundle' });
	assert.match(html(dialog.rows), /Also undoes: Ungroup a bundle/);

	store.undo(row('Bundle 2 threads').id);
	await flush();

	assert.deepEqual(dialog.rows, []);
	assert.equal(app.last().type, 'success');
	assert.equal(app.last().message, 'Undone. Nothing was sent. Also dropped: Ungroup a bundle.');
});

test('a double tap undoes one change, not also the row that moved up', async (t) => {
	quiet(t);
	const app = queueHarness({ offline: true });
	await archive(app, 'a');
	app.app.now += 1000;
	await archive(app, 'b');
	const { store, dialog, described } = dialogOver(app);
	store.open();
	const [first] = dialog.rows;

	store.undo(first.id);
	store.undo(first.id);
	store.undo(dialog.rows[0].id);
	await flush();
	assert.deepEqual(described(), ['Archive "Subject a"']);
	assert.equal(app.shown().includes('b'), true);
	assert.equal(app.shown().includes('a'), false);
	assert.equal(app.announcements.filter((one) => one.type === 'error').length, 0);

	app.app.now += REPEAT_TAP_MS;
	store.undo(dialog.rows[0].id);
	await flush();
	assert.deepEqual(described(), []);
});

test('what may already have been sent and has no reverse cannot be undone', async (t) => {
	quiet(t);
	const app = queueHarness();
	app.app.respond = () => refused(429, 'Gmail is limiting requests.', 'GMAIL_RATE_LIMITED');
	await app.actions.hideThread('a', { type: 'when-i-have-time' }, app.seen('a'));
	const { store, dialog } = dialogOver(app);

	store.open();

	assert.deepEqual(dialog.rows[0].undo, { kind: 'unavailable', reason: "It may already have been sent, and can't be reversed." });
	assert.equal(dialog.rows[0].problem, 'Last try failed: Gmail is limiting requests.');
	assert.match(html(dialog.rows), /disabled=""/);
});

test('a change whose reverse is queued cannot be undone twice', async (t) => {
	quiet(t);
	const app = queueHarness();
	app.app.respond = () => refused(429, 'Gmail is limiting requests.', 'GMAIL_RATE_LIMITED');
	await archive(app, 'a');
	const { store, row } = dialogOver(app);
	store.open();

	store.undo(row('Archive "Subject a"').id);
	await flush();

	assert.deepEqual(row('Archive "Subject a"').undo, { kind: 'unavailable', reason: 'It is being undone.' });
	assert.equal(row('Undo: Archive "Subject a"').undo.kind, 'available');
});

test('the line is told of changes held up, not of those being sent', async (t) => {
	quiet(t);
	const app = queueHarness();
	await app.queue.load();
	let answer;
	app.app.respond = () => new Promise((resolve) => { answer = resolve; });
	void archive(app, 'a');
	await flush();
	assert.equal(app.queue.waitingCount(), 1);
	assert.equal(app.queue.heldUpCount(), 0);

	answer(refused(429, 'Gmail is limiting requests.', 'GMAIL_RATE_LIMITED'));
	await flush();

	assert.equal(app.queue.heldUpCount(), 1);
});

test('subscribers are told when a change turns out to be held up', async (t) => {
	quiet(t);
	const app = queueHarness();
	await app.queue.load();
	app.app.respond = () => refused(429, 'Gmail is limiting requests.', 'GMAIL_RATE_LIMITED');
	const seen = [];
	app.queue.subscribe(() => seen.push(app.queue.heldUpCount()));

	await archive(app, 'a');
	await flush();

	assert.equal(seen.at(-1), 1);
});

const rowsOf = (...kinds) => kinds.map((kind, index) => ({
	id: `r${index}`,
	done: null,
	undo: kind ? { kind: 'available', alsoUndoes: null } : { kind: 'unavailable', reason: 'no' },
}));

test('the focus moves to the next usable Undo when its row goes, and else to the dialog', () => {
	assert.equal(focusTarget(rowsOf(true, true), { id: 'r1', index: 1 }), null);
	assert.deepEqual(focusTarget(rowsOf(true, false, true), { id: 'gone', index: 1 }), { kind: 'row', id: 'r2' });
	assert.deepEqual(focusTarget(rowsOf(true, false), { id: 'gone', index: 1 }), { kind: 'row', id: 'r0' });
	assert.deepEqual(focusTarget([], { id: 'gone', index: 0 }), { kind: 'dialog' });
});

test('a clock set back does not make later taps on Undo count as repeated ones', async (t) => {
	quiet(t);
	const app = queueHarness({ offline: true });
	await archive(app, 'a');
	await archive(app, 'b');
	const { store, dialog, described } = dialogOver(app);
	store.open();
	store.undo(dialog.rows[0].id);
	await flush();
	app.app.now -= 86_400_000;

	store.undo(dialog.rows.find((row) => row.done === null).id);
	await flush();

	assert.deepEqual(described(), []);
});
