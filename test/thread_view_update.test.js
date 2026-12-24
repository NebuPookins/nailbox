import test from 'node:test';
import assert from 'node:assert/strict';

import { firstUnseenId, inReplyToOf, markVisible, offersNotARealReply, replyStartedAgainst, seenOf, shownThreadOf, updatedView } from '../src/frontend/thread_view_update.js';
import { message, threadData } from './support/thread_data_fixtures.js';
import { NOW } from './support/mailbox_fixtures.js';

const ids = (view) => view.messages.map((one) => one.messageId);

/** The viewer showing m1, with a reply being written. */
function viewerShowing(data) {
	return { ...shownThreadOf(data), replyText: 'Half a reply', expanded: new Set(['m1']) };
}

test('a new reply is added below, keeping what is shown and the reply being written', () => {
	const view = viewerShowing(threadData(['m1']));

	const next = updatedView(view, threadData(['m1', 'm2']));

	assert.deepEqual(ids(next), ['m1', 'm2']);
	assert.equal(next.messages[0], view.messages[0]);
	assert.equal(next.replyText, 'Half a reply');
	assert.equal(next.expanded, view.expanded);
});

test('a message that arrives is not seen until it has been on screen', () => {
	const opened = viewerShowing(threadData(['m1']));
	const arrival = message('m2', { date: NOW + 1000 });

	const next = updatedView(opened, { ...threadData(['m1']), messages: [message('m1'), arrival] });

	assert.deepEqual(seenOf(next), { messageIds: ['m1'], lastUpdated: NOW });
	assert.equal(firstUnseenId(next), 'm2');
	assert.equal(markVisible(next, ['m1']), next);
	const seen = markVisible(next, ['m2']);
	assert.deepEqual(seenOf(seen), { messageIds: ['m1', 'm2'], lastUpdated: NOW + 1000 });
	assert.equal(firstUnseenId(seen), null);
});

test('a later download leaves an arrival unseen', () => {
	const next = updatedView(viewerShowing(threadData(['m1'])), threadData(['m1', 'm2']));

	const later = updatedView(next, threadData(['m1', 'm2'], { inInbox: false }));

	assert.deepEqual(seenOf(later).messageIds, ['m1']);
});

test('"Not a real reply" is not offered while a reply is unseen', () => {
	const opened = viewerShowing(threadData(['m1'], { replyMessageIds: ['m1'] }));
	assert.equal(offersNotARealReply(opened), true);

	const next = updatedView(opened, threadData(['m1', 'm2'], { replyMessageIds: ['m1', 'm2'] }));

	assert.equal(offersNotARealReply(next), false);
	assert.equal(offersNotARealReply(markVisible(next, ['m2'])), true);
});

test('nothing changes when the download says the same', () => {
	const data = threadData(['m1'], { replyMessageIds: ['m1'] });
	const view = viewerShowing(data);

	assert.equal(updatedView(view, structuredClone(data)), view);
});

test('a message deleted since is replaced by the notice, and the inbox and replies are updated', () => {
	const view = viewerShowing(threadData(['m1', 'm2']));

	const next = updatedView(view, {
		messages: [message('m1'), message('m2', { deleted: true })],
		inInbox: false,
		replyMessageIds: ['m1'],
	});

	assert.deepEqual(ids(next), ['m1']);
	assert.equal(next.deletedCount, 1);
	assert.equal(next.inInbox, false);
	assert.deepEqual(next.replyMessageIds, ['m1']);
});

test('a reply keeps answering the message it was started against', () => {
	const first = shownThreadOf(threadData(['m1']));
	const startedAgainst = replyStartedAgainst(first, null, 'H');
	const later = shownThreadOf(threadData(['m1', 'm2']));

	assert.equal(inReplyToOf(later, replyStartedAgainst(later, startedAgainst, 'Hi')), 'm1');
	assert.equal(inReplyToOf(later, replyStartedAgainst(later, startedAgainst, '')), 'm2');
	assert.equal(inReplyToOf({ ...later, messages: later.messages.slice(1) }, startedAgainst), 'm2');
});

test('a reply does not answer a message that has not been seen', () => {
	const next = updatedView(shownThreadOf(threadData(['m1'])), threadData(['m1', 'm2']));

	assert.equal(inReplyToOf(next, null), 'm1');
	assert.equal(inReplyToOf(next, replyStartedAgainst(next, null, 'H')), 'm1');
	assert.equal(inReplyToOf(markVisible(next, ['m2']), null), 'm2');
});

test('with nothing seen, a reply answers the last message', () => {
	const next = updatedView(shownThreadOf(threadData([])), threadData(['m1', 'm2']));

	assert.equal(inReplyToOf(next, null), 'm2');
});

test('an older message restored from the trash takes its place, unseen, and is not replied to', () => {
	const view = shownThreadOf({ ...threadData([]), messages: [message('m1', { deleted: true }), message('m2')] });

	const next = updatedView(view, threadData(['m1', 'm2']));

	assert.deepEqual(ids(next), ['m1', 'm2']);
	assert.equal(next.messages[1], view.messages[0]);
	assert.equal(firstUnseenId(next), 'm1');
	assert.deepEqual(seenOf(next).messageIds, ['m2']);
	assert.equal(inReplyToOf(next, null), 'm2');
});

const summaryMade = (createdAt) => ({ messageId: 'm1', summary: `Made ${createdAt}`, createdAt, model: 'a-model' });
const summarized = (createdAt) => ({ ...threadData([]), messages: [message('m1', { summary: summaryMade(createdAt) }), message('m2')] });

test('a summary made elsewhere since is added to the displayed message', () => {
	const view = viewerShowing(threadData(['m1', 'm2']));

	const next = updatedView(view, summarized('2026-01-01T00:00:00.000Z'));
	const newer = updatedView(next, summarized('2026-01-02T00:00:00.000Z'));

	assert.deepEqual(next.messages[0].summary, summaryMade('2026-01-01T00:00:00.000Z'));
	assert.equal(next.messages[0].body.html, view.messages[0].body.html);
	assert.equal(next.messages[1], view.messages[1]);
	assert.equal(next.unseenIds.size, 0);
	assert.deepEqual(newer.messages[0].summary, summaryMade('2026-01-02T00:00:00.000Z'));
});

test('an older or missing summary does not replace a displayed one', () => {
	const view = viewerShowing(summarized('2026-01-02T00:00:00.000Z'));

	assert.equal(updatedView(view, summarized('2026-01-01T00:00:00.000Z')), view);
	assert.equal(updatedView(view, threadData(['m1', 'm2'])), view);
});
