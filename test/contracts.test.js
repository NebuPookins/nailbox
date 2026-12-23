import test from 'node:test';
import assert from 'node:assert/strict';

import {
	makeValidationError,
	normalizeAppConfig,
	normalizeAnthropicConfig,
	normalizeGmailMoveThreadDto,
	normalizeGmailSendMessageDto,
	normalizeGoogleOAuthSetupDto,
	normalizeGroupingRulesConfig,
	normalizeHideUntilDto,
	normalizeRfc2822RequestDto,
	normalizeThreadMessageDto,
	normalizeThreadSummaryDto,
	validateThreadPayload,
} from '../src/server/validation/contracts.js';

test('normalizeAppConfig fills missing structured defaults', () => {
	const config = normalizeAppConfig({});
	assert.deepEqual(config.googleOAuth, {});
	assert.deepEqual(config.emailGroupingRules, {rules: []});
	assert.deepEqual(config.anthropic, {});
});

test('normalizeAnthropicConfig accepts the supported model and trims the API key', () => {
	assert.deepEqual(normalizeAnthropicConfig({apiKey: ' key ', model: 'claude-haiku-5-5'}), {
		apiKey: 'key', model: 'claude-haiku-5-5',
	});
	assert.throws(() => normalizeAnthropicConfig({model: 'not-a-model'}), {code: 'INVALID_CONTRACT'});
});

test('normalizeGroupingRulesConfig normalizes omitted rules', () => {
	assert.deepEqual(normalizeGroupingRulesConfig({}), {rules: []});
});

test('validateThreadPayload rejects malformed message payloads', () => {
	assert.throws(() => {
		validateThreadPayload({
			id: 'abc123',
			messages: [{
				id: 'm1',
				labelIds: [],
				internalDate: 1,
				payload: {},
			}],
		});
	}, (error) => error.code === 'INVALID_CONTRACT');
});

test('normalizeHideUntilDto coerces timestamps and rejects invalid values', () => {
	assert.deepEqual(normalizeHideUntilDto({type: 'timestamp', value: '42'}), {
		type: 'timestamp',
		value: 42,
	});
	assert.throws(() => {
		normalizeHideUntilDto({type: 'timestamp', value: 'nope'});
	}, (error) => error.code === 'INVALID_CONTRACT');
});

test('normalizeGoogleOAuthSetupDto trims values and falls back to the default redirect uri', () => {
	assert.deepEqual(normalizeGoogleOAuthSetupDto({
		clientId: ' abc ',
		clientSecret: ' secret ',
	}, 'https://example.com/callback'), {
		clientId: 'abc',
		clientSecret: 'secret',
		redirectUri: 'https://example.com/callback',
	});
});

test('normalizeGmailMoveThreadDto rejects empty label ids', () => {
	assert.throws(() => {
		normalizeGmailMoveThreadDto({labelId: ''});
	}, (error) => error.code === 'INVALID_CONTRACT');
});

test('normalizeGmailSendMessageDto validates required fields', () => {
	assert.deepEqual(normalizeGmailSendMessageDto({
		threadId: 'thread-1',
		raw: 'raw-payload',
	}), {
		threadId: 'thread-1',
		raw: 'raw-payload',
	});
});

test('normalizeRfc2822RequestDto rejects blank required fields', () => {
	assert.throws(() => {
		normalizeRfc2822RequestDto({
			threadId: 'thread-1',
			body: '',
			inReplyTo: 'message-1',
			myEmail: 'me@example.com',
		});
	}, (error) => error.code === 'INVALID_CONTRACT');
});

test('normalizeThreadSummaryDto validates response shape', () => {
	const summary = normalizeThreadSummaryDto({
		threadId: 't1',
		senders: [{name: 'Alice', email: 'alice@example.com'}],
		receivers: [{name: 'Bob', email: 'bob@example.com'}],
		lastUpdated: 1, lastReceived: 1,
		subject: 'Hi',
		snippet: null,
		messageIds: ['m1'],
		labelIds: ['INBOX'],
		visibility: 'updated',
		isWhenIHaveTime: false,
		totalTimeToReadSeconds: 30,
		recentMessageReadTimeSeconds: 15,
		awaitingReply: false,
	});

	assert.equal(summary.threadId, 't1');
	assert.equal(summary.receivers[0].email, 'bob@example.com');
});

test('normalizeThreadSummaryDto marks a thread starred when it has the STARRED label', () => {
	const summaryWithLabels = (labelIds) => normalizeThreadSummaryDto({
		threadId: 't1',
		senders: [],
		receivers: [],
		lastUpdated: 1, lastReceived: 1,
		subject: 'Hi',
		snippet: null,
		messageIds: ['m1'],
		labelIds,
		visibility: 'updated',
		isWhenIHaveTime: false,
		totalTimeToReadSeconds: 30,
		recentMessageReadTimeSeconds: 15,
		awaitingReply: false,
	});

	assert.equal(summaryWithLabels(['INBOX', 'STARRED']).starred, true);
	assert.equal(summaryWithLabels(['INBOX']).starred, false);
});

test('normalizeThreadMessageDto validates attachment shape', () => {
	const message = normalizeThreadMessageDto({
		deleted: false,
		messageId: 'm1',
		from: [{name: 'Alice', email: 'alice@example.com'}],
		senderVerification: 'verified',
		to: [{name: 'Bob', email: 'bob@example.com'}],
		date: 1,
		body: {
			original: '<p>Hello</p>',
			html: '<p>Hello</p>',
			plainText: 'Hello',
		},
		wordcount: 1,
		timeToReadSeconds: 1,
		attachments: [{filename: 'hello.txt', size: 5, attachmentId: 'att-1'}],
	});

	assert.equal(message.attachments[0].attachmentId, 'att-1');
});

test('makeValidationError marks the error code', () => {
	const error = makeValidationError('bad');
	assert.equal(error.code, 'INVALID_CONTRACT');
	assert.equal(error.message, 'bad');
});

test('normalizeThreadMessageDto rejects an unknown sender verification', () => {
	assert.throws(
		() => normalizeThreadMessageDto({
			deleted: false,
			messageId: 'm1',
			from: [],
			senderVerification: 'maybe',
			to: [],
			date: 1,
			body: {original: '', html: '', plainText: ''},
			wordcount: 0,
			timeToReadSeconds: 0,
			attachments: [],
		}),
		/senderVerification/,
	);
});
