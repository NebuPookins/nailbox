import test from 'node:test';
import assert from 'node:assert/strict';

import {renderModeFor, senderKeyOf, pickRenderMode, withPicks } from '../src/frontend/render_mode.js';
import {linkifySegments} from '../src/frontend/linkify.js';

test('renderModeFor uses the sender saved mode, matching the address case-insensitively', () => {
	assert.equal(renderModeFor({'al@example.com': 'reader'}, [{name: 'Al', email: 'Al@Example.com'}]), 'reader');
});

test('renderModeFor defaults to original for unknown senders and missing senders', () => {
	assert.equal(renderModeFor({'al@example.com': 'plain'}, [{name: 'Bo', email: 'bo@example.com'}]), 'original');
	assert.equal(renderModeFor({'al@example.com': 'plain'}, [null]), 'original');
	assert.equal(renderModeFor({}, []), 'original');
});

test('senderKeyOf is undefined when no sender has an email', () => {
	assert.equal(senderKeyOf([{name: 'No Email'}]), undefined);
});

test('linkifySegments separates URLs from surrounding text and drops trailing punctuation', () => {
	assert.deepEqual(linkifySegments('See https://example.com/a?b=1, then http://x.org.'), [
		{kind: 'text', text: 'See '},
		{kind: 'link', url: 'https://example.com/a?b=1'},
		{kind: 'text', text: ', then '},
		{kind: 'link', url: 'http://x.org'},
		{kind: 'text', text: '.'},
	]);
});

test('linkifySegments leaves text without URLs alone and never links other schemes', () => {
	assert.deepEqual(linkifySegments('no links javascript:alert(1)'), [{kind: 'text', text: 'no links javascript:alert(1)'}]);
	assert.deepEqual(linkifySegments(''), []);
});

const fromSender = (messageId, email) => ({ messageId, from: [{ name: 'S', email }] });
const SHOWN = [fromSender('1', 'a@example.com'), fromSender('2', 'A@example.com'), fromSender('3', 'b@example.com')];
const PICKED_OFFLINE = { senderModes: {}, messageModes: { 1: 'plain', 2: 'plain', 3: 'plain' } };

test('a mode picked online is the sender\'s, replacing what their messages had of their own', () => {
	const picked = pickRenderMode(PICKED_OFFLINE, SHOWN, SHOWN[0], 'reader', false);

	assert.deepEqual(picked, {
		senderModes: { 'a@example.com': 'reader' },
		messageModes: { 3: 'plain' },
		toSave: { senderKey: 'a@example.com', mode: 'reader' },
	});
});

test('a mode picked offline, or for a message without a sender, is only that message\'s', () => {
	const none = { senderModes: {}, messageModes: {} };

	assert.deepEqual(pickRenderMode(none, SHOWN, SHOWN[0], 'reader', true), { senderModes: {}, messageModes: { 1: 'reader' }, toSave: null });
	assert.deepEqual(pickRenderMode(none, [], { messageId: '9', from: [] }, 'plain', false), { senderModes: {}, messageModes: { 9: 'plain' }, toSave: null });
});

test('modes picked since loaded ones were asked for win over them', () => {
	const loaded = { 'a@example.com': 'plain', 'b@example.com': 'plain' };
	const picks = [{ senderKey: 'a@example.com', mode: 'reader' }, { senderKey: 'a@example.com', mode: 'original' }];

	assert.deepEqual(withPicks(loaded, picks), { 'a@example.com': 'original', 'b@example.com': 'plain' });
});
