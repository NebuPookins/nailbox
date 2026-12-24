import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { removeThreadFromBundle } from '../models/bundle.js';
import { createThreadRepository } from '../src/server/repositories/thread_repository.js';
import registerThreadActionRoutes from '../src/server/routes/thread_action_routes.js';
import { createThreadService } from '../src/server/services/thread_service.js';
import { asNotARealReply, emptyFollowUpState, followUpFactsOf, followUpOf, ignoreReplies, markNoReplyNeeded, replyMessageIds } from '../src/shared/follow_up.js';
import { newBundleId, isBundleId } from '../src/shared/bundle_id.js';
import { applyAction, applyActions, bundleThreadIds, captureThreads, threadIdsOutsideInbox } from '../src/shared/mailbox_actions.js';
import { mailboxView } from '../src/shared/mailbox.js';
import { Message } from '../models/message.js';
import { Thread } from '../models/thread.js';
import { fakeRoutes, threadRoute } from './support/fake_routes.js';
import { inMemoryBundles, inMemoryHideUntils } from './support/in_memory_stores.js';
import { bundle, DAY, HOUR, mailbox, NOW, rowIds, shape, thread } from './support/mailbox_fixtures.js';

const archive = (...threadIds) => ({ type: 'leave-inbox', threadIds, to: { kind: 'archive' } });
const view = (facts, now = NOW) => mailboxView(facts, now, 10);
const shownIds = (facts, now = NOW) => [...new Set(rowIds(view(facts, now)))];
const threadIn = (facts, threadId) => facts.threads.find((one) => one.threadId === threadId);

/** Applies the action, checking that applying it again changes nothing. */
function apply(facts, action) {
	const once = applyAction(facts, action);
	assert.deepEqual(applyAction(once, action), once);
	return once;
}

const RAISED = { kind: 'waiting', raiseAt: NOW - 1, hiddenUntilRaised: false };
const numbered = (count) => Array.from({ length: count }, (_, index) => thread(`t${index}`, { lastUpdated: NOW - 1000 - index }));

test('deleting a thread fills its group back up with the next most relevant one', () => {
	const facts = mailbox(numbered(13));

	const after = apply(facts, { type: 'leave-inbox', threadIds: ['t2'], to: { kind: 'trash' } });

	assert.deepEqual(shape(view(after)), [['Others', ['t0', 't1', 't3', 't4', 't5', 't6', 't7', 't8', 't9', 't10']]]);
});

test('each way out of the inbox changes the labels as Gmail does', () => {
	const facts = mailbox([thread('a', { labelIds: ['INBOX', 'UNREAD', 'Label_1'] })]);
	const labelsAfter = (to) => threadIn(apply(facts, { type: 'leave-inbox', threadIds: ['a'], to }), 'a').labelIds.toSorted();

	assert.deepEqual(labelsAfter({ kind: 'archive' }), ['Label_1', 'UNREAD']);
	assert.deepEqual(labelsAfter({ kind: 'spam' }), ['Label_1', 'SPAM', 'UNREAD']);
	assert.deepEqual(labelsAfter({ kind: 'trash' }), ['Label_1', 'TRASH', 'UNREAD']);
	assert.deepEqual(labelsAfter({ kind: 'label', labelId: 'Label_2' }), ['Label_1', 'Label_2']);
});

test('archiving a raised thread leaves it in "Awaiting reply" only; trashing it removes it', () => {
	const facts = mailbox([thread('a', { followUp: RAISED })]);

	assert.deepEqual(shape(view(apply(facts, archive('a')))), [['Awaiting reply', ['a']]]);
	assert.deepEqual(view(apply(facts, { type: 'leave-inbox', threadIds: ['a'], to: { kind: 'trash' } })), []);
});

test('a thread archived while awaiting a reply is raised when its time comes', () => {
	const facts = mailbox([thread('a', { followUp: { kind: 'waiting', raiseAt: NOW + DAY, hiddenUntilRaised: false } })]);

	const after = apply(facts, archive('a'));

	assert.deepEqual(view(after), []);
	assert.deepEqual(shape(view(after, NOW + DAY)), [['Awaiting reply', ['a']]]);
});

test('threads leaving the inbox shrink their bundle and dissolve it below two members', () => {
	const facts = mailbox(numbered(3), { bundles: [bundle('g', ['t0', 't1', 't2'])] });

	const shrunk = apply(facts, archive('t0'));
	assert.deepEqual(shrunk.bundles.map((one) => one.threadIds), [['t1', 't2']]);
	assert.deepEqual(shownIds(shrunk), ['g']);

	const dissolved = apply(shrunk, archive('t1'));
	assert.deepEqual(dissolved.bundles, []);
	assert.deepEqual(shownIds(dissolved), ['t2']);
});

test('bundles change as they do on the server when threads leave', async () => {
	const layout = { g: ['a', 'b', 'c', 'd'], h: ['e', 'f'], i: ['x', 'y'] };
	for (const leaving of [['a'], ['a', 'b'], ['a', 'b', 'c'], ['a', 'b', 'c', 'd'], ['e'], ['a', 'e', 'z'], []]) {
		const server = inMemoryBundles(Object.fromEntries(Object.entries(layout).map(([id, threadIds]) => (
			[id, { bundleId: id, threadIds: [...threadIds], createdAt: NOW - DAY }]
		))));
		for (const threadId of leaving) {
			await removeThreadFromBundle(server, threadId);
		}

		const after = apply(mailbox([], { bundles: Object.entries(layout).map(([id, threadIds]) => bundle(id, threadIds)) }), archive(...leaving));

		assert.deepEqual(after.bundles, server.listBundles(), leaving.join());
	}
});

test('only held threads can be outside the inbox, and a bundle lists all its members', () => {
	const facts = mailbox([thread('a'), thread('b', { labelIds: ['SENT'] })], { bundles: [bundle('g', ['a', 'b', 'gone'])] });

	assert.deepEqual([...threadIdsOutsideInbox(facts)], ['b']);
	assert.deepEqual(bundleThreadIds(facts, 'g'), ['a', 'b', 'gone']);
	assert.deepEqual(bundleThreadIds(facts, 'nope'), []);
});

test('restoring brings back a thread a newer mailbox no longer has, with its hide-until, but not its bundle', () => {
	const hideUntil = { type: 'when-i-have-time', hiddenOn: NOW };
	const facts = mailbox([thread('a'), thread('b')], { bundles: [bundle('g', ['a', 'b'])], hideUntils: { a: hideUntil } });
	const threads = captureThreads(facts, ['a']);
	const newer = mailbox([thread('b')]);

	const after = apply(newer, { type: 'restore', threads, removedLabelIds: [] });

	assert.deepEqual(after.bundles, []);
	assert.deepEqual(after.hideUntils, { a: hideUntil });
	assert.deepEqual(threadIn(after, 'a'), threadIn(facts, 'a'));
});

test('restoring keeps a newer copy of the thread', () => {
	const facts = mailbox([thread('a')]);
	const newer = mailbox([thread('a', { lastUpdated: NOW, subject: 'A reply arrived', labelIds: ['UNREAD'] })]);

	const after = apply(newer, { type: 'restore', threads: captureThreads(facts, ['a']), removedLabelIds: [] });

	assert.equal(threadIn(after, 'a').subject, 'A reply arrived');
	assert.deepEqual(threadIn(after, 'a').labelIds.toSorted(), ['INBOX', 'UNREAD']);
});

test('a hidden thread leaves the list until its time', () => {
	const facts = mailbox(numbered(2));

	const after = apply(facts, { type: 'hide', hideUntils: { t0: { type: 'timestamp', value: NOW + HOUR, hiddenOn: NOW } } });

	assert.deepEqual(shownIds(after), ['t1']);
	assert.deepEqual(shownIds(after, NOW + HOUR + 1).toSorted(), ['t0', 't1']);
});

test('hiding matches what the server records', async () => {
	for (const hideUntil of [{ type: 'timestamp', value: NOW + DAY }, { type: 'when-i-have-time' }]) {
		const server = inMemoryHideUntils();
		await (hideUntil.type === 'timestamp' ? server.hideUntilTimestamp('a', hideUntil.value) : server.hideUntilIHaveTime('a'));
		const recorded = server.get({ threadId: 'a', lastUpdated: 0 });

		const after = apply(mailbox([thread('a')]), { type: 'hide', hideUntils: { a: { ...hideUntil, hiddenOn: recorded.hiddenOn } } });

		assert.deepEqual(after.hideUntils.a, recorded);
	}
});

test('starring puts the thread in "Starred", and unstarring takes it out', () => {
	const starred = apply(mailbox([thread('a')]), { type: 'set-starred', threadId: 'a', starred: true });
	assert.deepEqual(shape(view(starred)), [['Starred', ['a']], ['Others', ['a']]]);

	const unstarred = apply(starred, { type: 'set-starred', threadId: 'a', starred: false });
	assert.deepEqual(shape(view(unstarred)), [['Others', ['a']]]);
});

test('"No reply needed" and its Undo, also for a thread outside the inbox that the server dropped', () => {
	const facts = mailbox([thread('sent', { labelIds: ['SENT'], followUp: RAISED })]);
	const [captured] = captureThreads(facts, ['sent']);

	const done = apply(facts, { type: 'set-follow-up', captured, followUp: { kind: 'untracked' } });
	assert.deepEqual(view(done), []);

	const undone = apply(mailbox([]), { type: 'set-follow-up', captured, followUp: captured.thread.followUp });
	assert.deepEqual(shape(view(undone)), [['Awaiting reply', ['sent']]]);
});

test('a follow-up change does not bring back an inbox thread that has since gone', () => {
	const [captured] = captureThreads(mailbox([thread('a', { followUp: RAISED })]), ['a']);

	const after = apply(mailbox([]), { type: 'set-follow-up', captured, followUp: { kind: 'untracked' } });

	assert.deepEqual(after.threads, []);
});

test('a follow-up change does not override a thread that got a message the user did not have', () => {
	const [captured] = captureThreads(mailbox([thread('a', { messageIds: ['m1'], followUp: RAISED })]), ['a']);
	const newer = mailbox([thread('a', { messageIds: ['m1', 'm2'], followUp: RAISED })]);

	const after = apply(newer, { type: 'set-follow-up', captured, followUp: { kind: 'untracked' } });

	assert.deepEqual(threadIn(after, 'a').followUp, RAISED);
});

test('"Not a real reply" leaves the follow-up as the server would compute it', () => {
	const message = (id, from, at, labelIds) => new Message({
		id, threadId: 't', labelIds, internalDate: String(at),
		payload: { headers: [{ name: 'From', value: from }, { name: 'To', value: from === 'me@example.com' ? 'al@example.com' : 'me@example.com' }] },
	});
	const sent = message('s', 'me@example.com', NOW - 10 * DAY, ['SENT']);
	const reply = message('r', 'al@example.com', NOW - 2, ['INBOX']);
	const other = message('o', 'bo@example.com', NOW - 1, ['INBOX']);
	for (const messages of [[sent, reply], [sent, reply, other], [sent, other]]) {
		for (const state of [emptyFollowUpState(0), ignoreReplies(emptyFollowUpState(0), 't', ['o']), markNoReplyNeeded(emptyFollowUpState(0), 't', 's')]) {
			const facts = followUpFactsOf(messages);
			const followUpIn = (followUps) => followUpOf({ threadId: 't', facts, state: followUps, businessDays: 3 });
			const replyIds = replyMessageIds('t', facts, state);

			assert.deepEqual(asNotARealReply(followUpIn(state)), followUpIn(ignoreReplies(state, 't', replyIds)));
		}
	}
});

test('a new bundle shows at once, and edits, merges and ungrouping follow', () => {
	const facts = mailbox(numbered(5), { bundles: [bundle('old', ['t3', 't4'])] });

	const created = apply(facts, { type: 'create-bundle', bundle: bundle('g', ['t0', 't1']) });
	assert.deepEqual(shownIds(created), ['g', 't2', 'old']);

	const merged = apply(created, { type: 'update-bundle', bundleId: 'g', threadIds: ['t0', 't1', 't3', 't4'], mergeBundleIds: ['old'] });
	assert.deepEqual(shownIds(merged), ['g', 't2']);

	const ungrouped = apply(merged, { type: 'delete-bundle', bundleId: 'g' });
	assert.deepEqual(shownIds(ungrouped), ['t0', 't1', 't2', 't3', 't4']);
});

test('updating a bundle that is gone changes nothing', () => {
	const facts = mailbox(numbered(2), { bundles: [bundle('other', ['t0', 't1'])] });

	assert.deepEqual(apply(facts, { type: 'update-bundle', bundleId: 'g', threadIds: ['t0', 't1'], mergeBundleIds: ['other'] }), facts);
});

test('new bundle ids are well-formed and differ', () => {
	const ids = Array.from({ length: 20 }, () => newBundleId());

	assert.ok(ids.every(isBundleId));
	assert.equal(new Set(ids).size, ids.length);
});

/** Enough of Gmail's thread API to run the thread action routes against. */
function fakeGmail(threads) {
	const store = new Map(threads.map((one) => [one.id, one]));
	const modify = (id, { addLabelIds = [], removeLabelIds = [] }) => {
		const current = store.get(id);
		store.set(id, {
			...current,
			historyId: String(Number(current.historyId) + 1),
			messages: current.messages.map((message) => ({
				...message,
				labelIds: [...new Set([...message.labelIds.filter((label) => !removeLabelIds.includes(label)), ...addLabelIds])],
			})),
		});
		return store.get(id);
	};
	return async ({ path: requestPath, json }) => {
		const [, , id, verb] = requestPath.split('/');
		switch (verb) {
			case 'modify': return modify(id, json);
			case 'trash': return modify(id, { addLabelIds: ['TRASH'], removeLabelIds: ['INBOX'] });
			case 'untrash': return modify(id, { removeLabelIds: ['TRASH'] });
			default: return structuredClone(store.get(id));
		}
	};
}

function gmailThread(id, { from = 'al@example.com', labelIds = ['INBOX', 'UNREAD'] } = {}) {
	return {
		id,
		historyId: '1',
		messages: [{
			id: `m${id}`,
			threadId: id,
			labelIds,
			internalDate: String(NOW - HOUR),
			snippet: 'Hello',
			payload: {
				headers: [
					{ name: 'From', value: from },
					{ name: 'To', value: from === 'me@example.com' ? 'al@example.com' : 'me@example.com' },
					{ name: 'Subject', value: `Subject ${id}` },
				],
				mimeType: 'text/plain',
				body: { data: '' },
			},
		}],
	};
}

/** The real thread action routes, service and repository, over a temporary directory and a fake Gmail. */
async function server(t, gmailThreads) {
	const threadsDirectory = await mkdtemp(path.join(tmpdir(), 'mailbox-actions-'));
	t.after(() => rm(threadsDirectory, { recursive: true, force: true }));
	const threadRepository = createThreadRepository({ threadsDirectory, threadModelModule: { Thread } });
	const bundles = inMemoryBundles({ g: { bundleId: 'g', threadIds: ['b1', 'b2', 'b3'], createdAt: NOW - DAY } });
	const threadService = createThreadService({ threadRepository, bundles, followUps: { read: () => emptyFollowUpState(0) } });
	const lastRefresheds = { markRefreshed: async () => {} };
	for (const payload of gmailThreads) {
		await threadService.saveThreadPayload({ threadPayload: payload, lastRefresheds });
	}
	const routes = fakeRoutes();
	const gmail = fakeGmail(gmailThreads);
	registerThreadActionRoutes(routes.app, {
		bundles,
		lastRefresheds,
		logger: { error: (message) => { throw new Error(message); }, info() {}, warn() {} },
		threadRepository,
		threadService,
		withGmailApi: (_res, callback) => callback(gmail),
	});
	return {
		async post(verb, threadId, body) {
			return (await routes.call('POST', threadRoute(verb), { params: [threadId], body })).body;
		},
		mailbox: () => threadService.getMailbox({ hideUntils: inMemoryHideUntils(), bundles: bundles.listBundles(), groupingRules: { rules: [] } }),
	};
}

const EXITS = [
	{ verb: 'archive', to: { kind: 'archive' }, undo: 'unarchive' },
	{ verb: 'trash', to: { kind: 'trash' }, undo: 'untrash' },
	{ verb: 'spam', to: { kind: 'spam' }, undo: 'unspam' },
	{ verb: 'move', to: { kind: 'label', labelId: 'Label_9' }, undo: 'unmove', body: { labelId: 'Label_9' } },
];

for (const exit of EXITS) {
	for (const [kind, options] of [['a plain thread', {}], ['a thread awaiting a reply', { from: 'me@example.com', labelIds: ['INBOX', 'SENT'] }]]) {
		test(`${exit.verb} and ${exit.undo} of ${kind} list what the server would`, async (t) => {
			const app = await server(t, [gmailThread('b1', options), gmailThread('b2'), gmailThread('b3')]);
			const before = await app.mailbox();
			assert.deepEqual(before.threads.map((one) => one.threadId).toSorted(), ['b1', 'b2', 'b3']);
			const later = NOW + 30 * DAY;
			// Gmail doesn't promise the order of a thread's labels.
			const viewAt = (facts, now) => mailboxView(
				{ ...facts, threads: facts.threads.map((one) => ({ ...one, labelIds: one.labelIds.toSorted() })) },
				now,
				10,
			);
			const sameView = (predicted, actual) => {
				assert.deepEqual(viewAt(predicted, NOW), viewAt(actual, NOW));
				assert.deepEqual(viewAt(predicted, later), viewAt(actual, later));
			};

			const response = await app.post(exit.verb, 'b1', { ...exit.body, seenMessageIds: ['mb1'] });
			const left = apply(before, { type: 'leave-inbox', threadIds: ['b1'], to: exit.to });
			sameView(left, await app.mailbox());

			await app.post(exit.undo, 'b1', response);
			const removedLabelIds = exit.verb === 'move' ? [...response.addedLabelIds, 'UNREAD'] : [];
			const restored = apply(left, { type: 'restore', threads: captureThreads(before, ['b1']), removedLabelIds });
			sameView(restored, await app.mailbox());
		});
	}
}

test('applying many actions at once gives the same as one after another', () => {
	const threads = ['a', 'b', 'c', 'd', 'e'].map((id) => thread(id));
	const start = mailbox(threads, { bundles: [bundle('g', ['a', 'b', 'c'])] });
	const captured = (id) => ({ thread: thread(id) });
	const actions = [
		{ type: 'set-starred', threadId: 'a', starred: true },
		{ type: 'leave-inbox', threadIds: ['a'], to: { kind: 'trash' } },
		{ type: 'set-follow-up', captured: captured('a'), followUp: { kind: 'no-reply-needed' } },
		{ type: 'hide', hideUntils: { b: { type: 'when-i-have-time', hiddenOn: NOW } } },
		{ type: 'leave-inbox', threadIds: ['b'], to: { kind: 'archive' } },
		{ type: 'create-bundle', bundle: bundle('h', ['d', 'e']) },
		{ type: 'set-follow-up', captured: captured('gone'), followUp: { kind: 'untracked' } },
		{ type: 'restore', threads: [captured('a')], removedLabelIds: ['TRASH'] },
		{ type: 'leave-inbox', threadIds: ['d'], to: { kind: 'label', labelId: 'L' } },
		{ type: 'set-starred', threadId: 'a', starred: false },
	];

	assert.deepEqual(applyActions(start, actions), actions.reduce(applyAction, start));
});
