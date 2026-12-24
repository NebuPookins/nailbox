import test from 'node:test';
import assert from 'node:assert/strict';

import { createAppApi } from '../src/frontend/api.js';
import { UNMONITORED } from './support/unmonitored.js';

test('api methods return a failed Result instead of rejecting when the request cannot reach the server', async (t) => {
	t.mock.method(globalThis, 'fetch', async () => {
		throw new TypeError('Failed to fetch');
	});
	t.mock.method(console, 'error', () => {});

	const result = await createAppApi(UNMONITORED).sendMessage({ threadId: 'thread-1', raw: 'raw-message' });

	assert.equal(result.ok, false);
	assert.equal(result.error.message, 'Failed to fetch');
});

function respondWith(t, body) {
	t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }));
}

test('loadMailbox returns the mailbox the server sent', async (t) => {
	const mailbox = {
		threads: [{
			threadId: 'a', senders: [{ name: 'Al' }], receivers: [], lastUpdated: 1, lastReceived: 1, subject: 's', snippet: null,
			messageIds: ['m'], labelIds: ['INBOX'], totalTimeToReadSeconds: 1, recentMessageReadTimeSeconds: 1,
			followUp: { kind: 'replied', raiseAt: 5, hiddenUntilRaisedIfNotReal: true },
		}],
		hideUntils: { a: { type: 'timestamp', value: '20', hiddenOn: 10 }, b: { type: 'when-i-have-time', hiddenOn: 3 } },
		bundles: [{ bundleId: 'bnd_0123456789abcdef', threadIds: ['a', 'b'], createdAt: 2 }],
		groupingRules: { rules: [{ name: 'Work', priority: 1, sortType: 'shortest', conditions: [{ type: 'subject', value: 'x' }] }] },
	};
	respondWith(t, mailbox);

	assert.deepEqual(await createAppApi(UNMONITORED).loadMailbox(), { ok: true, value: mailbox });
});

test('loadMailbox fails on a response that is not a mailbox', async (t) => {
	t.mock.method(console, 'error', () => {});
	respondWith(t, { threads: [{ threadId: 'a' }] });

	assert.equal((await createAppApi(UNMONITORED).loadMailbox()).ok, false);
});

const THREAD = {
	messages: [{
		deleted: false, messageId: 'm1', from: [{ name: 'Al' }], senderVerification: 'verified', to: [], date: 1,
		body: { html: '<p>h\u00e9</p>', plainText: 'h\u00e9' }, wordcount: 1, timeToReadSeconds: 1, attachments: [],
	}],
	inInbox: true,
	replyMessageIds: [],
};

function respondWithStream(t, chunks, { status = 200, failure } = {}) {
	const body = new ReadableStream({
		start(controller) {
			chunks.forEach((chunk) => controller.enqueue(chunk));
		},
		pull(controller) {
			if (failure === undefined) {
				controller.close();
			} else {
				controller.error(failure);
			}
		},
	});
	t.mock.method(globalThis, 'fetch', async () => new Response(body, { status, headers: { 'content-type': 'application/json' } }));
}

/** The bytes of `value` as JSON, a few at a time, so that some characters are split. */
function chunked(value) {
	const bytes = new TextEncoder().encode(JSON.stringify(value));
	return Array.from({ length: Math.ceil(bytes.length / 3) }, (_, i) => bytes.slice(i * 3, i * 3 + 3));
}

test('getThreadData tells of progress as the response arrives', async (t) => {
	const chunks = chunked(THREAD);
	respondWithStream(t, chunks);
	let progress = 0;

	const result = await createAppApi(UNMONITORED).getThreadData('a', { onProgress: () => { progress++; } });

	assert.deepEqual(result, { ok: true, value: THREAD });
	// Once for the headers and once per chunk.
	assert.equal(progress, chunks.length + 1);
});

test('getThreadData reports the server\'s error while telling of progress', async (t) => {
	respondWithStream(t, chunked({ message: 'No such thread' }), { status: 404 });

	const result = await createAppApi(UNMONITORED).getThreadData('a', { onProgress: () => {} });

	assert.equal(result.ok, false);
	assert.equal(result.error.message, 'No such thread');
	assert.equal(result.error.status, 404);
});

test('getThreadData fails when the response breaks off', async (t) => {
	respondWithStream(t, chunked(THREAD).slice(0, 2), { failure: new TypeError('network lost') });

	const result = await createAppApi(UNMONITORED).getThreadData('a', { onProgress: () => {} });

	assert.equal(result.ok, false);
	assert.equal(result.error.message, 'network lost');
});

test('getThreadData fails on a response without a body', async (t) => {
	t.mock.method(globalThis, 'fetch', async () => new Response(null, { headers: { 'content-type': 'application/json' } }));

	const result = await createAppApi(UNMONITORED).getThreadData('a', { onProgress: () => {} });

	assert.equal(result.ok, false);
});

test('a mailbox request its caller aborts does not count as Nailbox being unreachable', async (t) => {
	t.mock.method(console, 'error', () => {});
	const abort = new AbortController();
	t.mock.method(globalThis, 'fetch', async (url, { signal }) => new Promise((resolve, reject) => {
		signal.addEventListener('abort', () => reject(signal.reason));
	}));
	const reports = [];
	const api = createAppApi({ isOffline: () => false, report: (outcome) => reports.push(outcome) });

	const pending = api.loadMailbox({ signal: abort.signal });
	abort.abort();

	assert.equal((await pending).ok, false);
	assert.deepEqual(reports, []);
});
