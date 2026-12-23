import test from 'node:test';
import assert from 'node:assert/strict';

import { Message } from '../models/message.js';
import {
	addBusinessDays,
	emptyFollowUpState,
	followUpFactsOf,
	followUpOf,
	followUpStatus,
	followUpStatusAt,
	ignoreReplies,
	markNoReplyNeeded,
	replyMessageIds,
	unignoreReplies,
} from '../src/shared/follow_up.js';
import { groupThreads } from '../src/shared/grouping_rules.js';
import { loadFollowUpRepository } from '../src/server/repositories/follow_up_repository.js';
import { createThreadService } from '../src/server/services/thread_service.js';
import { startFollowUpReminderWatcher } from '../src/server/services/follow_up_reminder_watcher.js';
import { normalizeFollowUpState, normalizeProfileSetupDto } from '../src/server/validation/contracts.js';

const ME = 'me@example.com';
const ALICE = 'alice@example.com';
const BOB = 'bob@example.com';

// Friday 13 November 2026, 3pm local time.
const FRIDAY_3PM = new Date(2026, 10, 13, 15).getTime();
const DAY = 24 * 60 * 60 * 1000;

function message({ id, from, to = [], cc = [], labelIds = [], at }) {
	const headers = [
		{ name: 'From', value: from },
		...(to.length > 0 ? [{ name: 'To', value: to.join(', ') }] : []),
		...(cc.length > 0 ? [{ name: 'Cc', value: cc.join(', ') }] : []),
	];
	return { id, threadId: 't1', labelIds, internalDate: String(at), payload: { headers } };
}

function sentByMe({ id, from = ME, to = [ALICE], cc, at }) {
	return message({ id, from, to, cc, labelIds: ['SENT'], at });
}

function receivedFrom({ id, from, at }) {
	return message({ id, from, to: [ME], labelIds: ['INBOX'], at });
}

function factsOf(messageData) {
	return followUpFactsOf(messageData.map((data) => new Message(data)));
}

function statusOf(messageData, { state = emptyFollowUpState(0), now, businessDays = 3 } = {}) {
	return followUpStatus({ threadId: 't1', facts: factsOf(messageData), state, businessDays, now });
}

test('addBusinessDays skips weekends', () => {
	assert.equal(addBusinessDays(FRIDAY_3PM, 3), new Date(2026, 10, 18, 15).getTime());
	const saturday10am = new Date(2026, 10, 14, 10).getTime();
	assert.equal(addBusinessDays(saturday10am, 1), new Date(2026, 10, 16, 10).getTime());
});

test('a thread I wrote in is raised once the business days pass without a reply', () => {
	const messages = [sentByMe({ id: 's1', at: FRIDAY_3PM })];

	assert.equal(statusOf(messages, { now: FRIDAY_3PM + 4 * DAY }).kind, 'waiting');
	assert.equal(statusOf(messages, { now: FRIDAY_3PM + 5 * DAY }).kind, 'raised');
	assert.equal(statusOf(messages, { now: FRIDAY_3PM + 1 * DAY, businessDays: 1 }).kind, 'waiting');
	assert.equal(statusOf(messages, { now: FRIDAY_3PM + 3 * DAY, businessDays: 1 }).kind, 'raised');
});

test('mail I sent before tracking started is not tracked', () => {
	const messages = [sentByMe({ id: 's1', at: FRIDAY_3PM })];
	const state = emptyFollowUpState(FRIDAY_3PM + 1);

	assert.equal(statusOf(messages, { state, now: FRIDAY_3PM + 30 * DAY }).kind, 'untracked');
});

test('only a reply from someone I sent my latest message to stops tracking', () => {
	const sent = sentByMe({ id: 's1', to: [ALICE], cc: [BOB], at: FRIDAY_3PM });
	const later = FRIDAY_3PM + 30 * DAY;

	assert.equal(statusOf([sent, receivedFrom({ id: 'r1', from: 'carol@example.com', at: FRIDAY_3PM + 1 })], { now: later }).kind, 'raised');
	assert.equal(statusOf([sent, receivedFrom({ id: 'r1', from: `Bob <${BOB}>`, at: FRIDAY_3PM + 1 })], { now: later }).kind, 'untracked');
	// A reply that arrived before my latest message doesn't count.
	assert.equal(statusOf([receivedFrom({ id: 'r0', from: ALICE, at: FRIDAY_3PM - 1 }), sent], { now: later }).kind, 'raised');
});

test('a second follow-up of mine restarts the clock', () => {
	const messages = [
		sentByMe({ id: 's1', at: FRIDAY_3PM - 10 * DAY }),
		receivedFrom({ id: 'r1', from: ALICE, at: FRIDAY_3PM - 9 * DAY }),
		sentByMe({ id: 's2', at: FRIDAY_3PM }),
	];

	assert.equal(statusOf(messages, { now: FRIDAY_3PM + 1 * DAY }).kind, 'waiting');
	assert.equal(statusOf(messages, { now: FRIDAY_3PM + 5 * DAY }).kind, 'raised');
});

test('"No reply needed" lasts until my next message', () => {
	const first = [sentByMe({ id: 's1', at: FRIDAY_3PM })];
	const state = markNoReplyNeeded(emptyFollowUpState(0), 't1', 's1');
	const later = FRIDAY_3PM + 30 * DAY;

	assert.equal(statusOf(first, { state, now: later }).kind, 'untracked');
	assert.equal(statusOf([...first, sentByMe({ id: 's2', at: FRIDAY_3PM + DAY })], { state, now: later }).kind, 'raised');
});

test('"Not a real reply" ignores every reply since my latest message and hides the thread until it is raised', () => {
	const messages = [
		sentByMe({ id: 's1', at: FRIDAY_3PM }),
		receivedFrom({ id: 'r1', from: ALICE, at: FRIDAY_3PM + 1 }),
		receivedFrom({ id: 'r2', from: ALICE, at: FRIDAY_3PM + 2 }),
	];
	const initial = emptyFollowUpState(0);
	assert.deepEqual(replyMessageIds('t1', factsOf(messages), initial), ['r1', 'r2']);

	const ignored = ignoreReplies(initial, 't1', ['r1', 'r2']);
	assert.deepEqual(replyMessageIds('t1', factsOf(messages), ignored), []);
	assert.deepEqual(statusOf(messages, { state: ignored, now: FRIDAY_3PM + DAY }), {
		kind: 'waiting',
		hiddenUntilRaised: true,
	});
	// Already past the reminder: straight to "Awaiting reply".
	assert.equal(statusOf(messages, { state: ignored, now: FRIDAY_3PM + 30 * DAY }).kind, 'raised');
	// Undo makes them count again.
	assert.equal(statusOf(messages, { state: unignoreReplies(ignored, 't1', ['r1', 'r2']), now: FRIDAY_3PM + 30 * DAY }).kind, 'untracked');
});

test('followUpOf says when a thread I wrote in is raised, or that a reply or nothing is tracked', () => {
	const sent = sentByMe({ id: 's1', at: FRIDAY_3PM });
	const replied = [sent, receivedFrom({ id: 'r1', from: ALICE, at: FRIDAY_3PM + 1 })];
	const wednesday3pm = new Date(2026, 10, 18, 15).getTime();
	const of = (messages, state = emptyFollowUpState(0)) => followUpOf({ threadId: 't1', facts: factsOf(messages), state, businessDays: 3 });

	assert.deepEqual(of([sent]), { kind: 'waiting', raiseAt: wednesday3pm, hiddenUntilRaised: false });
	assert.deepEqual(of(replied), { kind: 'replied', raiseAt: wednesday3pm, hiddenUntilRaisedIfNotReal: true });
	// The newest message is from someone else, so it isn't what "Not a real reply" ignores.
	const followedByOther = [...replied, receivedFrom({ id: 'r2', from: 'other@example.com', at: FRIDAY_3PM + 2 })];
	assert.deepEqual(of(followedByOther), { kind: 'replied', raiseAt: wednesday3pm, hiddenUntilRaisedIfNotReal: false });
	// Unless that one is already ignored.
	assert.deepEqual(of(followedByOther, ignoreReplies(emptyFollowUpState(0), 't1', ['r2'])), { kind: 'replied', raiseAt: wednesday3pm, hiddenUntilRaisedIfNotReal: true });
	assert.deepEqual(of(replied, ignoreReplies(emptyFollowUpState(0), 't1', ['r1'])), { kind: 'waiting', raiseAt: wednesday3pm, hiddenUntilRaised: true });
	assert.deepEqual(of([sent], markNoReplyNeeded(emptyFollowUpState(0), 't1', 's1')), { kind: 'untracked' });
	assert.deepEqual(of([receivedFrom({ id: 'r0', from: ALICE, at: FRIDAY_3PM })]), { kind: 'untracked' });
});

test('followUpStatusAt raises a waiting thread from raiseAt on, and never a replied one', () => {
	const waiting = { kind: 'waiting', raiseAt: FRIDAY_3PM, hiddenUntilRaised: true };

	assert.deepEqual(followUpStatusAt(waiting, FRIDAY_3PM - 1), { kind: 'waiting', hiddenUntilRaised: true });
	assert.deepEqual(followUpStatusAt(waiting, FRIDAY_3PM), { kind: 'raised' });
	assert.deepEqual(followUpStatusAt({ kind: 'replied', raiseAt: FRIDAY_3PM, hiddenUntilRaisedIfNotReal: false }, FRIDAY_3PM + DAY), { kind: 'untracked' });
});

function summaryOf(messageData, labelIds) {
	return {
		type: 'thread',
		threadId: 't1',
		senders: [],
		receivers: [],
		lastUpdated: 5, lastReceived: 5,
		subject: 'Subject',
		snippet: null,
		messageIds: [],
		labelIds,
		totalTimeToReadSeconds: 0,
		recentMessageReadTimeSeconds: 0,
		followUpFacts: factsOf(messageData),
	};
}

// Hidden after every message here and already expired, so always visible.
const VISIBLE = {
	get: () => ({ type: 'timestamp', value: 0, hiddenOn: Number.MAX_SAFE_INTEGER }),
	comparator: () => () => 0,
};

async function listedThreads(summary, { state = emptyFollowUpState(0), now }) {
	const threadService = createThreadService({
		threadRepository: { listThreadSummaries: async () => [summary] },
		followUps: { read: () => state },
	});
	return threadService.getMostRelevantThreads({ hideUntils: VISIBLE, followUpBusinessDays: 3, now });
}

test('a raised thread outside the inbox is listed as awaiting a reply; before that it is not listed', async () => {
	const summary = summaryOf([sentByMe({ id: 's1', at: FRIDAY_3PM })], ['SENT']);

	assert.deepEqual(await listedThreads(summary, { now: FRIDAY_3PM + DAY }), []);
	const raised = await listedThreads(summary, { now: FRIDAY_3PM + 5 * DAY });
	assert.deepEqual(raised.map((thread) => [thread.threadId, thread.awaitingReply]), [['t1', true]]);
});

test('a tracked inbox thread keeps its place until raised, unless its reply was marked "Not a real reply"', async () => {
	const messages = [sentByMe({ id: 's1', at: FRIDAY_3PM }), receivedFrom({ id: 'r1', from: ALICE, at: FRIDAY_3PM + 1 })];
	const summary = summaryOf(messages, ['INBOX', 'SENT']);
	const ignored = ignoreReplies(emptyFollowUpState(0), 't1', ['r1']);

	assert.deepEqual((await listedThreads(summary, { now: FRIDAY_3PM + DAY })).map((thread) => thread.awaitingReply), [false]);
	assert.deepEqual(await listedThreads(summary, { state: ignored, now: FRIDAY_3PM + DAY }), []);
	assert.deepEqual((await listedThreads(summary, { state: ignored, now: FRIDAY_3PM + 5 * DAY })).map((thread) => thread.awaitingReply), [true]);
});

function threadRow(threadId, { awaitingReply = false, labelIds = ['INBOX'], subject = 'Hello', email = 'x@example.com' } = {}) {
	return {
		type: 'thread',
		threadId,
		senders: [{ name: 'X', email }],
		receivers: [],
		lastUpdated: 1, lastReceived: 1,
		subject,
		snippet: null,
		messageIds: [],
		labelIds,
		visibility: 'visible',
		isWhenIHaveTime: false,
		totalTimeToReadSeconds: 0,
		recentMessageReadTimeSeconds: 0,
		awaitingReply,
	};
}

const WORK_RULES = {
	rules: [{ name: 'Work', priority: 10, sortType: 'mostRecent', conditions: [{ type: 'sender_email', value: '@work.com' }] }],
};

function labelsAndIds(groups) {
	return groups.map((group) => [group.label, group.items.map((item) => item.threadId ?? item.bundleId)]);
}

test('"Awaiting reply" comes after "Others" and before the rules\' groups; a raised inbox thread is in both', () => {
	const groups = groupThreads([
		threadRow('other'),
		threadRow('work', { email: 'boss@work.com' }),
		threadRow('raisedInbox', { awaitingReply: true }),
		threadRow('raisedSent', { awaitingReply: true, labelIds: ['SENT'] }),
	], [], WORK_RULES, () => 0);

	assert.deepEqual(labelsAndIds(groups), [
		['Others', ['other', 'raisedInbox']],
		['Awaiting reply', ['raisedInbox', 'raisedSent']],
		['Work', ['work']],
	]);
});

test('a bundle with a raised member shows whole in "Awaiting reply"', () => {
	const groups = groupThreads(
		[threadRow('a', { awaitingReply: true }), threadRow('b')],
		[{ bundleId: 'bundle-1', threadIds: ['a', 'b'] }],
		WORK_RULES,
		() => 0,
	);

	assert.deepEqual(labelsAndIds(groups), [
		['Others', ['bundle-1']],
		['Awaiting reply', ['bundle-1']],
	]);
	assert.equal(groups[1].items[0].awaitingReply, true);
});

test('saveThreadPayload keeps a thread outside the inbox cached while it awaits a reply', async () => {
	let saved = false;
	const threadService = createThreadService({
		threadRepository: {
			evictThread: async () => {
				throw new Error('should not evict a thread awaiting a reply');
			},
			readHistoryId: async () => undefined,
			saveThreadJson: async () => {
				saved = true;
				return true;
			},
		},
		followUps: { read: () => emptyFollowUpState(0) },
	});

	const result = await threadService.saveThreadPayload({
		threadPayload: { id: 'abc123', historyId: '9', messages: [{ ...sentByMe({ id: 's1', at: FRIDAY_3PM }), threadId: 'abc123' }] },
		lastRefresheds: { markRefreshed: async () => {} },
	});

	assert.equal(saved, true);
	assert.deepEqual(result, { status: 200, changed: true });
});

test('the follow-up repository starts tracking on its first run and keeps choices across loads', async () => {
	const files = new Map();
	const fileioImpl = {
		readJsonFromOptionalFile: async (path) => files.get(path),
		saveJsonToFile: async (json, path) => { files.set(path, structuredClone(json)); },
	};

	const first = await loadFollowUpRepository({ fileioImpl, path: 'followUps.json', now: () => 1000 });
	assert.deepEqual(files.get('followUps.json'), { trackingSince: 1000, noReplyNeeded: {}, notRealReplies: {} });
	await first.markNoReplyNeeded('t1', 's1');
	await first.ignoreReplies('t2', ['r1']);

	const second = await loadFollowUpRepository({ fileioImpl, path: 'followUps.json', now: () => 5000 });
	assert.deepEqual(second.read(), { trackingSince: 1000, noReplyNeeded: { t1: 's1' }, notRealReplies: { t2: ['r1'] } });
});

test('normalizeFollowUpState rejects malformed choices', () => {
	assert.throws(() => normalizeFollowUpState({ trackingSince: 1, noReplyNeeded: { t1: 5 } }, 0), /noReplyNeeded/);
	assert.deepEqual(normalizeFollowUpState(undefined, 7), emptyFollowUpState(7));
});

test('the profile form sets the follow-up business days, which must be a whole number of at least 1', () => {
	const form = { clientId: 'id', clientSecret: 'secret', redirectUri: 'http://localhost/cb' };

	assert.deepEqual(normalizeProfileSetupDto({ ...form, followUpBusinessDays: '5' }, 'http://localhost/cb', {}).followUpReminder, { businessDays: 5 });
	assert.throws(() => normalizeProfileSetupDto({ ...form, followUpBusinessDays: '0' }, 'http://localhost/cb', {}), /businessDays/);
	assert.throws(() => normalizeProfileSetupDto({ ...form, followUpBusinessDays: '1.5' }, 'http://localhost/cb', {}), /businessDays/);
});

test('mail I sent only to myself is not tracked', () => {
	const note = sentByMe({ id: 's1', to: [`Me <${ME}>`], at: FRIDAY_3PM });

	assert.equal(statusOf([note], { now: FRIDAY_3PM + 30 * DAY }).kind, 'untracked');
});

test('mail I sent only to a variant of my own address is not tracked', () => {
	const later = FRIDAY_3PM + 30 * DAY;
	const statusOfMail = (from, to) => statusOf([sentByMe({ id: 's1', from, to, at: FRIDAY_3PM })], { now: later }).kind;

	assert.equal(statusOfMail(ME, ['Me+notes@example.com']), 'untracked');
	assert.equal(statusOfMail('jane.doe@gmail.com', ['janedoe+notes@gmail.com']), 'untracked');
	// Dots only stop mattering at Gmail; elsewhere this is someone else.
	assert.equal(statusOfMail('jane.doe@example.com', ['janedoe@example.com']), 'raised');
	// Someone else was also addressed, so they can still reply.
	assert.equal(statusOfMail(ME, ['me+notes@example.com', ALICE]), 'raised');
});

test('the reminder watcher tells clients to refetch when a thread is newly raised', async () => {
	const notifications = [];
	let raised = [];
	const watcher = startFollowUpReminderWatcher({
		intervalMs: 60_000,
		listRaisedThreadIds: async () => raised,
		notifyThreadsChanged: (reason) => notifications.push(reason),
		scheduleInterval: () => 0,
	});

	await watcher.check();
	raised = ['t1'];
	await watcher.check();
	await watcher.check();
	raised = [];
	await watcher.check();

	assert.deepEqual(notifications, ['follow-up-raised']);
});

test('a choice whose save fails is undone', async () => {
	let failSaves = false;
	const repository = await loadFollowUpRepository({
		fileioImpl: {
			readJsonFromOptionalFile: async () => ({ trackingSince: 1, noReplyNeeded: {}, notRealReplies: {} }),
			saveJsonToFile: async () => { if (failSaves) throw new Error('disk full'); },
		},
		path: 'followUps.json',
	});
	failSaves = true;

	await assert.rejects(repository.markNoReplyNeeded('t1', 's1'), /disk full/);
	assert.deepEqual(repository.read().noReplyNeeded, {});
});

test('a deleted thread is never raised, however long the wait', () => {
	const deleted = [{ ...sentByMe({ id: 'm1', at: FRIDAY_3PM }), labelIds: ['SENT', 'TRASH'] }];
	assert.deepEqual(statusOf(deleted, { now: FRIDAY_3PM + 30 * DAY }), { kind: 'untracked' });
});

test('a thread whose only trashed message is an older one is still raised', () => {
	const messages = [
		{ ...receivedFrom({ id: 'm0', from: ALICE, at: FRIDAY_3PM - DAY }), labelIds: ['INBOX', 'TRASH'] },
		sentByMe({ id: 'm1', at: FRIDAY_3PM }),
	];
	assert.deepEqual(statusOf(messages, { now: FRIDAY_3PM + 30 * DAY }), { kind: 'raised' });
});

test('trashing my latest message stops the reminder even if the thread has other live messages', () => {
	const messages = [
		receivedFrom({ id: 'm0', from: ALICE, at: FRIDAY_3PM - DAY }),
		{ ...sentByMe({ id: 'm1', at: FRIDAY_3PM }), labelIds: ['SENT', 'TRASH'] },
	];
	assert.deepEqual(statusOf(messages, { now: FRIDAY_3PM + 30 * DAY }), { kind: 'untracked' });
});
