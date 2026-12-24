/**
 * The client queues actions and sends them later, sometimes twice, so each
 * action route must be safe to repeat, right when it arrives late, and must
 * say whether a failure is worth retrying.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { BundleData } from '../models/bundle.js';
import { HideUntilData } from '../models/hide_until.js';
import threadModel from '../models/thread.js';
import { loadFollowUpRepository } from '../src/server/repositories/follow_up_repository.js';
import { createThreadRepository } from '../src/server/repositories/thread_repository.js';
import registerBundleRoutes from '../src/server/routes/bundle_routes.js';
import registerFollowUpRoutes from '../src/server/routes/follow_up_routes.js';
import registerThreadActionRoutes from '../src/server/routes/thread_action_routes.js';
import registerThreadRoutes from '../src/server/routes/thread_routes.js';
import { createThreadService } from '../src/server/services/thread_service.js';
import { fakeRoutes } from './support/fake_routes.js';

const ME = 'me@example.com';
const ALICE = 'alice@example.com';

/** A message from Alice, unless `mine`. */
function message(id, at, { mine = false, labelIds = mine ? ['SENT'] : ['INBOX'] } = {}) {
	const [from, to] = mine ? [ME, ALICE] : [ALICE, ME];
	return {
		id,
		labelIds,
		internalDate: String(at),
		payload: {
			mimeType: 'text/plain',
			headers: [{ name: 'From', value: from }, { name: 'To', value: to }, { name: 'Subject', value: 'Hi' }],
			body: { data: Buffer.from('hello').toString('base64url') },
		},
	};
}

function httpError(status, responseBody = null) {
	return Object.assign(new Error(`HTTP ${status}`), { status, responseBody });
}

/** Gmail's threads, changed the way Gmail changes them. `failure` makes requests reject. */
function fakeGmail(threads) {
	const state = new Map(Object.entries(threads).map(([id, messages]) => [id, structuredClone(messages)]));
	let historyId = 1;
	let failure = () => null;
	const relabel = (messages, { addLabelIds = [], removeLabelIds = [] }) => {
		for (const one of messages) {
			one.labelIds = [...new Set([...one.labelIds.filter((id) => !removeLabelIds.includes(id)), ...addLabelIds])];
		}
		historyId += 1;
	};
	async function request({ method = 'GET', path: requestPath, json }) {
		const [, collection, id, verb] = requestPath.split('/');
		const error = failure({ method, id });
		if (error) {
			throw error;
		}
		const messages = collection === 'messages'
			? [...state.values()].flat().filter((one) => one.id === id)
			: state.get(id);
		if (messages === undefined || messages.length === 0) {
			throw httpError(404);
		}
		if (method === 'GET') {
			return { id, historyId: String(historyId), messages: structuredClone(messages) };
		}
		const changes = {
			modify: json,
			trash: { addLabelIds: ['TRASH'], removeLabelIds: ['INBOX'] },
			untrash: { removeLabelIds: ['TRASH'] },
		};
		relabel(messages, changes[verb]);
		return { id };
	}
	return {
		request,
		failWith(next) { failure = next; },
		receive(threadId, one) { state.set(threadId, [...state.get(threadId), one]); historyId += 1; },
		forget(threadId) { state.delete(threadId); },
		relabel: (threadId, change) => relabel(state.get(threadId), change),
		labels: () => Object.fromEntries([...state].map(([threadId, messages]) => [
			threadId,
			Object.fromEntries(messages.map((one) => [one.id, one.labelIds.toSorted()])),
		])),
	};
}

/** Every action route over a fake Gmail, with the real cache and models in a temporary directory. */
async function world(t, threads, { bundles: initialBundles = {} } = {}) {
	const directory = await mkdtemp(path.join(tmpdir(), 'railbox-repeat-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const gmail = fakeGmail(threads);
	const bundles = new BundleData(structuredClone(initialBundles));
	bundles.save = async () => {};
	const hideRecords = {};
	const hideUntils = new HideUntilData(hideRecords);
	hideUntils.save = async () => {};
	const followUps = await loadFollowUpRepository({
		fileioImpl: { readJsonFromOptionalFile: async () => ({ trackingSince: 0 }), saveJsonToFile: async () => {} },
	});
	const threadRepository = createThreadRepository({ threadModelModule: threadModel, threadsDirectory: directory });
	const threadService = createThreadService({ threadRepository, bundles, followUps });
	const routes = fakeRoutes();
	const dependencies = {
		bundles,
		followUps,
		hideUntils,
		lastRefresheds: { markRefreshed: async () => {} },
		logger: { error() {}, info() {}, warn() {} },
		threadRepository,
		threadService,
		withGmailApi: (_res, callback) => callback(gmail.request),
	};
	for (const register of [registerThreadActionRoutes, registerFollowUpRoutes, registerBundleRoutes, registerThreadRoutes]) {
		register(routes.app, dependencies);
	}

	const thread = (threadId, verb, body, method = 'POST') => routes.call(
		method,
		(route) => route.endsWith(`)\\/${verb.replace('/', '\\/')}$/`),
		{ params: [threadId], body },
	);
	const bundle = (method, suffix, bundleId, body) => routes.call(
		method,
		(route) => route === `/api/bundles${suffix}`,
		{ params: { bundleId }, body },
	);
	for (const threadId of Object.keys(threads)) {
		await thread(threadId, 'refresh');
	}

	/** Everything a request may change, apart from the times it was made. */
	async function outcome() {
		const summaries = await threadRepository.listThreadSummaries();
		return structuredClone({
			gmail: gmail.labels(),
			cache: Object.fromEntries(summaries.map((one) => [one.threadId, one.labelIds.toSorted()]).toSorted()),
			bundles: bundles.listBundles().map(({ createdAt, ...rest }) => rest),
			hidden: Object.fromEntries(Object.entries(hideRecords).map(([id, { hiddenOn, ...rest }]) => [id, rest])),
			followUps: followUps.read(),
		});
	}

	return { gmail, bundles, followUps, hideRecords, thread, bundle, outcome };
}

const succeeded = (res) => res.statusCode >= 200 && res.statusCode < 300;

/** Sends the request twice: both succeed, and the second changes nothing. Returns both responses. */
async function sendTwice(server, send) {
	const first = await send();
	const afterOnce = await server.outcome();
	const second = await send();
	assert.ok(succeeded(first), `first answered ${first.statusCode}`);
	assert.ok(succeeded(second), `second answered ${second.statusCode}`);
	assert.deepEqual(await server.outcome(), afterOnce);
	return [first, second];
}

const INBOX_THREADS = { a: [message('a1', 100)], b: [message('b1', 100)], c: [message('c1', 100)] };
const SEEN_A = { seenMessageIds: ['a1'] };
const seenOf = (...ids) => ({ seenMessageIdsByThreadId: Object.fromEntries(ids.map((id) => [id, [`${id}1`]])) });
const throughOf = (...ids) => ({ seenThroughByThreadId: Object.fromEntries(ids.map((id) => [id, 100])) });
const GROUP = (...threadIds) => ({ g: { bundleId: 'g', threadIds, createdAt: 1 } });

for (const [verb, undo] of [['trash', 'untrash'], ['archive', 'unarchive'], ['spam', 'unspam']]) {
	test(`${verb} and ${undo} can each be sent twice`, async (t) => {
		const server = await world(t, INBOX_THREADS);

		await sendTwice(server, () => server.thread('a', verb, SEEN_A));
		assert.equal((await server.outcome()).gmail.a.a1.includes('INBOX'), false);
		await sendTwice(server, () => server.thread('a', undo));
		assert.equal((await server.outcome()).gmail.a.a1.includes('INBOX'), true);
	});
}

test('move and unmove can each be sent twice, and a repeated move still says what it added', async (t) => {
	const server = await world(t, INBOX_THREADS);

	const [first, second] = await sendTwice(server, () => server.thread('a', 'move', { ...SEEN_A, labelId: 'Label_1', sawLabel: false }));
	assert.deepEqual(first.body, { addedLabelIds: ['Label_1'] });
	assert.deepEqual(second.body, first.body);
	await sendTwice(server, () => server.thread('a', 'unmove', second.body));

	assert.deepEqual((await server.outcome()).gmail.a.a1, ['INBOX']);
});

test('a repeated move of a thread that had the label leaves it for Undo to keep', async (t) => {
	const server = await world(t, { a: [message('a1', 100, { labelIds: ['INBOX', 'Label_1'] })] });

	const [first, second] = await sendTwice(server, () => server.thread('a', 'move', { ...SEEN_A, labelId: 'Label_1', sawLabel: true }));

	assert.deepEqual(first.body, { addedLabelIds: [] });
	assert.deepEqual(second.body, { addedLabelIds: [] });
});

test('star and unstar can each be sent twice', async (t) => {
	const server = await world(t, INBOX_THREADS);

	await sendTwice(server, () => server.thread('a', 'star', SEEN_A));
	assert.ok((await server.outcome()).gmail.a.a1.includes('STARRED'));
	await sendTwice(server, () => server.thread('a', 'unstar'));
	assert.ok(!(await server.outcome()).gmail.a.a1.includes('STARRED'));
});

test('a late star goes on the latest message the user had seen, however often it is sent', async (t) => {
	const server = await world(t, INBOX_THREADS);
	server.gmail.receive('a', message('a2', 200));

	await sendTwice(server, () => server.thread('a', 'star', SEEN_A));

	const { a } = (await server.outcome()).gmail;
	assert.ok(a.a1.includes('STARRED'));
	assert.ok(!a.a2.includes('STARRED'));
});

test('hiding a thread can be sent twice', async (t) => {
	const server = await world(t, INBOX_THREADS);

	await sendTwice(server, () => server.thread('a', 'hideUntil', { type: 'timestamp', value: 5, seenThrough: 100 }, 'PUT'));

	assert.deepEqual((await server.outcome()).hidden.a, { type: 'timestamp', value: 5, seenThrough: 100 });
});

const SENT_THREAD = { a: [message('a1', 100, { mine: true, labelIds: ['SENT', 'INBOX'] })] };
const REPLIED = { a: [...SENT_THREAD.a, message('a2', 200)] };

test('"No reply needed" and its Undo can each be sent twice', async (t) => {
	const server = await world(t, SENT_THREAD);

	await sendTwice(server, () => server.thread('a', 'no-reply-needed', SEEN_A));
	assert.deepEqual(server.followUps.read().noReplyNeeded, { a: 'a1' });
	await sendTwice(server, () => server.thread('a', 'no-reply-needed/undo'));
	assert.deepEqual(server.followUps.read().noReplyNeeded, {});
});

test('a repeated "No reply needed" succeeds after the thread has left the cache', async (t) => {
	const server = await world(t, { a: [message('a1', 100, { mine: true })] });
	await server.thread('a', 'no-reply-needed', SEEN_A);
	// Nothing is awaited any more, so this evicts it.
	await server.thread('a', 'refresh');

	await sendTwice(server, () => server.thread('a', 'no-reply-needed', SEEN_A));
	await sendTwice(server, () => server.thread('a', 'no-reply-needed/undo'));
});

test('a late "No reply needed" leaves a message I sent since tracked', async (t) => {
	const server = await world(t, SENT_THREAD);
	server.gmail.receive('a', message('a2', 200, { mine: true }));
	await server.thread('a', 'refresh');

	await sendTwice(server, () => server.thread('a', 'no-reply-needed', SEEN_A));

	assert.deepEqual(server.followUps.read().noReplyNeeded, {});
});

test('"Not a real reply" and its Undo can each be sent twice, with the same ids', async (t) => {
	const server = await world(t, REPLIED);

	const [first, second] = await sendTwice(server, () => server.thread('a', 'not-a-real-reply', { messageIds: ['a2'] }));
	assert.deepEqual(first.body, { messageIds: ['a2'] });
	assert.deepEqual(second.body, first.body);
	await sendTwice(server, () => server.thread('a', 'not-a-real-reply/undo', first.body));
	assert.deepEqual(server.followUps.read().notRealReplies, {});
});

test('"Not a real reply" only ignores the replies it names', async (t) => {
	const server = await world(t, REPLIED);
	server.gmail.receive('a', message('a3', 300));
	await server.thread('a', 'refresh');

	const res = await server.thread('a', 'not-a-real-reply', { messageIds: ['a2', 'a1', 'ffff'] });

	assert.deepEqual(res.body, { messageIds: ['a2'] });
	assert.deepEqual(server.followUps.read().notRealReplies, { a: ['a2'] });
});

test('"Not a real reply" naming no reply is refused', async (t) => {
	const server = await world(t, REPLIED);

	const res = await server.thread('a', 'not-a-real-reply', { messageIds: ['a1'] });

	assert.equal(res.statusCode, 409);
});

test('creating, editing and dissolving a bundle can each be sent twice', async (t) => {
	const server = await world(t, { ...INBOX_THREADS, d: [message('d1', 100)], e: [message('e1', 100)] });
	const bundleId = 'bnd_0123456789abcdef';
	await server.bundle('POST', '', undefined, { bundleId: 'bnd_fedcba9876543210', threadIds: ['d', 'e'] });

	await sendTwice(server, () => server.bundle('POST', '', undefined, { bundleId, threadIds: ['a', 'b'] }));
	await sendTwice(server, () => server.bundle('PUT', '/:bundleId', bundleId, { threadIds: ['a', 'b', 'd', 'e'], mergeBundleIds: ['bnd_fedcba9876543210'] }));
	assert.deepEqual((await server.outcome()).bundles, [{ bundleId, threadIds: ['a', 'b', 'd', 'e'] }]);
	const [, again] = await sendTwice(server, () => server.bundle('DELETE', '/:bundleId', bundleId));

	assert.deepEqual(again.body, { threadIds: [] });
	assert.deepEqual((await server.outcome()).bundles, []);
});

test('a late bundle edit leaves out threads that have since left the inbox', async (t) => {
	const server = await world(t, INBOX_THREADS, { bundles: GROUP('a', 'b') });
	await server.thread('c', 'archive', { seenMessageIds: ['c1'] });

	await sendTwice(server, () => server.bundle('PUT', '/:bundleId', 'g', { threadIds: ['a', 'b', 'c'] }));

	assert.deepEqual((await server.outcome()).bundles, [{ bundleId: 'g', threadIds: ['a', 'b'] }]);
});

test('a late bundle edit that leaves one thread dissolves the bundle, and can be repeated', async (t) => {
	const server = await world(t, INBOX_THREADS, { bundles: GROUP('a', 'b') });
	await server.thread('b', 'archive', { seenMessageIds: ['b1'] });
	await server.thread('c', 'archive', { seenMessageIds: ['c1'] });

	await sendTwice(server, () => server.bundle('PUT', '/:bundleId', 'g', { threadIds: ['a', 'c'] }));

	assert.deepEqual((await server.outcome()).bundles, []);
});

test('editing a bundle that is gone while its threads remain is refused', async (t) => {
	const server = await world(t, INBOX_THREADS);

	const res = await server.bundle('PUT', '/:bundleId', 'g', { threadIds: ['a', 'b'] });

	assert.equal(res.statusCode, 404);
	assert.deepEqual((await server.outcome()).bundles, []);
});

test('hiding a bundle can be sent twice, and hides the listed threads after it is gone', async (t) => {
	const server = await world(t, INBOX_THREADS, { bundles: GROUP('a', 'b', 'c') });
	const body = { type: 'when-i-have-time', ...throughOf('a', 'b') };

	await sendTwice(server, () => server.bundle('PUT', '/:bundleId/hideUntil', 'g', body));
	assert.deepEqual(Object.keys((await server.outcome()).hidden), ['a', 'b']);

	server.bundles.deleteBundle('g');
	await sendTwice(server, () => server.bundle('PUT', '/:bundleId/hideUntil', 'g', { type: 'when-i-have-time', ...throughOf('c') }));
	assert.deepEqual(Object.keys((await server.outcome()).hidden), ['a', 'b', 'c']);
});

for (const [verb, extra] of [['archive', {}], ['label', { labelId: 'Label_1' }]]) {
	const done = { threadIds: ['a', 'b'], alreadyOutThreadIds: [], skippedThreadIds: [], failedThreadIds: [], retryableThreadIds: [] };

	test(`bundle ${verb} can be sent twice, the bundle being gone the second time`, async (t) => {
		const server = await world(t, INBOX_THREADS, { bundles: GROUP('a', 'b') });

		const [first, second] = await sendTwice(server, () => server.bundle('POST', `/:bundleId/${verb}`, 'g', { ...extra, ...seenOf('a', 'b') }));

		assert.deepEqual(first.body, done);
		assert.deepEqual(second.body, { ...done, alreadyOutThreadIds: ['a', 'b'] });
		assert.deepEqual((await server.outcome()).gmail.c.c1, ['INBOX']);
	});

	test(`a late bundle ${verb} acts on listed threads that left the bundle, and no others`, async (t) => {
		const server = await world(t, INBOX_THREADS, { bundles: GROUP('b', 'c') });

		const res = await server.bundle('POST', `/:bundleId/${verb}`, 'g', { ...extra, ...seenOf('a', 'b') });

		assert.deepEqual(res.body, { ...done, skippedThreadIds: ['c'] });
		const { gmail } = await server.outcome();
		assert.ok(!gmail.a.a1.includes('INBOX') && !gmail.b.b1.includes('INBOX'));
		assert.ok(gmail.c.c1.includes('INBOX'));
	});

	test(`bundle ${verb} counts a thread Gmail no longer has as done`, async (t) => {
		const server = await world(t, INBOX_THREADS, { bundles: GROUP('a', 'b') });
		server.gmail.forget('b');

		const res = await server.bundle('POST', `/:bundleId/${verb}`, 'g', { ...extra, ...seenOf('a', 'b') });

		assert.deepEqual(res.body, done);
	});

	test(`a repeated bundle ${verb} keeps a thread that got a new message since`, async (t) => {
		const server = await world(t, INBOX_THREADS, { bundles: GROUP('a', 'b') });
		const send = () => server.bundle('POST', `/:bundleId/${verb}`, 'g', { ...extra, ...seenOf('a', 'b') });
		await send();
		server.gmail.receive('b', message('b2', 200));

		const res = await send();

		assert.deepEqual(res.body, { ...done, threadIds: ['a'], alreadyOutThreadIds: ['a'], skippedThreadIds: ['b'] });
		assert.ok((await server.outcome()).gmail.b.b2.includes('INBOX'));
	});

	test(`bundle ${verb} says which failures are worth retrying`, async (t) => {
		const server = await world(t, INBOX_THREADS, { bundles: GROUP('a', 'b', 'c') });
		server.gmail.failWith(({ method, id }) => (method === 'POST' && id !== 'a' ? httpError(id === 'b' ? 429 : 400) : null));

		const res = await server.bundle('POST', `/:bundleId/${verb}`, 'g', { ...extra, ...seenOf('a', 'b', 'c') });

		assert.deepEqual(res.body.failedThreadIds, ['b', 'c']);
		assert.deepEqual(res.body.retryableThreadIds, ['b']);
	});

	test(`bundle ${verb} rejects a listed id that is not a thread id`, async (t) => {
		const server = await world(t, INBOX_THREADS);

		const res = await server.bundle('POST', `/:bundleId/${verb}`, 'g', { ...extra, seenMessageIdsByThreadId: { '../a': ['a1'] } });

		assert.equal(res.statusCode, 400);
	});
}

const GMAIL_ACTIONS = [
	['trash', SEEN_A],
	['archive', SEEN_A],
	['spam', SEEN_A],
	['move', { ...SEEN_A, labelId: 'Label_1' }],
	['untrash'],
	['unarchive'],
	['unspam'],
	['unmove', { addedLabelIds: [] }],
	['star', SEEN_A],
	['unstar'],
];

test('an action on a thread Gmail no longer has answers 404 with a message', async (t) => {
	const server = await world(t, INBOX_THREADS);
	server.gmail.forget('a');

	for (const [verb, body] of GMAIL_ACTIONS) {
		const res = await server.thread('a', verb, body);

		assert.equal(res.statusCode, 404, verb);
		assert.equal(res.body.code, 'GMAIL_NOT_FOUND', verb);
		assert.ok(res.body.humanErrorMessage, verb);
	}
});

test('undoing "No reply needed" on an uncached thread Gmail no longer has answers 404', async (t) => {
	const server = await world(t, INBOX_THREADS);
	server.gmail.forget('a');
	await server.thread('a', 'refresh');

	const res = await server.thread('a', 'no-reply-needed/undo');

	assert.equal(res.statusCode, 404);
	assert.equal(res.body.code, 'GMAIL_NOT_FOUND');
});

const FAILURES = [
	['a rate limit', httpError(429), 429, 'GMAIL_RATE_LIMITED'],
	['a quota refusal', httpError(403, { error: { errors: [{ reason: 'userRateLimitExceeded' }] } }), 429, 'GMAIL_RATE_LIMITED'],
	['a Gmail server error', httpError(500), 503, 'GMAIL_UNAVAILABLE'],
	['no connection to Gmail', new TypeError('fetch failed'), 503, 'GMAIL_UNAVAILABLE'],
	['a request Gmail rejects', httpError(400), 400, 'GMAIL_REJECTED'],
];

for (const [name, error, status, code] of FAILURES) {
	test(`every action tells the client about ${name}`, async (t) => {
		const server = await world(t, INBOX_THREADS, { bundles: GROUP('a', 'b') });
		server.gmail.failWith(() => error);

		const responses = [
			...await Promise.all(GMAIL_ACTIONS.map(([verb, body]) => server.thread('a', verb, body))),
			await server.bundle('POST', '/:bundleId/archive', 'g', seenOf('a', 'b')),
			await server.bundle('POST', '/:bundleId/label', 'g', { labelId: 'Label_1', ...seenOf('a', 'b') }),
		];

		for (const res of responses) {
			assert.equal(res.statusCode, status);
			assert.equal(res.body.code, code);
			assert.ok(res.body.humanErrorMessage);
		}
	});
}
