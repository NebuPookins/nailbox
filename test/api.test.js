import test from 'node:test';
import assert from 'node:assert/strict';

import { createAppApi } from '../src/frontend/api.js';

test('api methods return a failed Result instead of rejecting when the request cannot reach the server', async (t) => {
	t.mock.method(globalThis, 'fetch', async () => {
		throw new TypeError('Failed to fetch');
	});
	t.mock.method(console, 'error', () => {});

	const result = await createAppApi().sendMessage({ threadId: 'thread-1', raw: 'raw-message' });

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

	assert.deepEqual(await createAppApi().loadMailbox(), { ok: true, value: mailbox });
});

test('loadMailbox fails on a response that is not a mailbox', async (t) => {
	t.mock.method(console, 'error', () => {});
	respondWith(t, { threads: [{ threadId: 'a' }] });

	assert.equal((await createAppApi().loadMailbox()).ok, false);
});
