import test from 'node:test';
import assert from 'node:assert/strict';

import { unseenMessageIds } from '../src/server/domain/unseen_messages.js';

const inbox = (id) => ({ id, labelIds: ['INBOX'] });

test('nothing is unseen when every message was seen', () => {
	assert.deepEqual(unseenMessageIds([inbox('m1'), inbox('m2')], ['m2', 'm1']), []);
});

test('a new message from someone else is unseen', () => {
	assert.deepEqual(unseenMessageIds([inbox('m1'), inbox('m2'), { id: 'm3' }], ['m1']), ['m2', 'm3']);
});

test('my own, draft and deleted messages are never news', () => {
	for (const label of ['SENT', 'DRAFT', 'TRASH']) {
		assert.deepEqual(unseenMessageIds([inbox('m1'), { id: 'm2', labelIds: ['INBOX', label] }], ['m1']), [], label);
	}
});
