import test from 'node:test';
import assert from 'node:assert/strict';

import { HideUntilData } from '../models/hide_until.js';
import { visibilityOf } from '../src/shared/hide_until.js';

const HOUR = 60 * 60 * 1000;
/** The start of an hour. */
const NOW = 500_000 * HOUR;

function sortThreadIds(hideUntilJson, threads) {
	return threads.toSorted(new HideUntilData(hideUntilJson).comparator(NOW)).map((thread) => thread.threadId);
}

test('a thread updated since it was hidden until I have time sorts with new threads by recency', () => {
	const hideUntilJson = {
		replied: {type: 'when-i-have-time', hiddenOn: 100},
	};
	const threads = [
		{threadId: 'older', lastUpdated: 150},
		{threadId: 'replied', lastUpdated: 300},
		{threadId: 'newer', lastUpdated: 200},
	];

	assert.deepEqual(sortThreadIds(hideUntilJson, threads), ['replied', 'newer', 'older']);
});

test('a thread updated since it was hidden until I have time sorts before hidden threads that were not', () => {
	const hideUntilJson = {
		replied: {type: 'when-i-have-time', hiddenOn: 100},
		quiet: {type: 'when-i-have-time', hiddenOn: 100},
		snoozed: {type: 'timestamp', value: 50, hiddenOn: 100},
	};
	const threads = [
		{threadId: 'quiet', lastUpdated: 90},
		{threadId: 'snoozed', lastUpdated: 90},
		{threadId: 'replied', lastUpdated: 300},
	];

	assert.deepEqual(sortThreadIds(hideUntilJson, threads), ['replied', 'snoozed', 'quiet']);
});

test('threads updated since they were hidden sort by recency however they were hidden', () => {
	const hideUntilJson = {
		snoozed: {type: 'timestamp', value: 500, hiddenOn: 100},
		deferred: {type: 'when-i-have-time', hiddenOn: 100},
	};
	const threads = [
		{threadId: 'snoozed', lastUpdated: 200},
		{threadId: 'deferred', lastUpdated: 300},
	];

	assert.deepEqual(sortThreadIds(hideUntilJson, threads), ['deferred', 'snoozed']);
	assert.deepEqual(sortThreadIds(hideUntilJson, threads.toReversed()), ['deferred', 'snoozed']);
});

test('threads updated at the same time rank consistently whichever way they are compared', () => {
	const comparator = new HideUntilData({
		deferred: {type: 'when-i-have-time', hiddenOn: 100},
	}).comparator(NOW);
	const deferred = {threadId: 'deferred', lastUpdated: 200};
	const fresh = {threadId: 'fresh', lastUpdated: 200};

	assert.notEqual(comparator(deferred, fresh), 0);
	assert.equal(comparator(deferred, fresh), -comparator(fresh, deferred));
});

test('starred threads sort first among new threads, then by recency', () => {
	const threads = [
		{threadId: 'newest', lastUpdated: 300, starred: false},
		{threadId: 'old-starred', lastUpdated: 100, starred: true},
		{threadId: 'newer-starred', lastUpdated: 200, starred: true},
	];

	assert.deepEqual(sortThreadIds({}, threads), ['newer-starred', 'old-starred', 'newest']);
});

test('starred threads sort first among threads whose Later expired, then by when they were hidden', () => {
	const hideUntilJson = {
		'first-hidden': {type: 'timestamp', value: 50, hiddenOn: 10},
		'later-hidden-starred': {type: 'timestamp', value: 50, hiddenOn: 20},
		'last-hidden-starred': {type: 'timestamp', value: 50, hiddenOn: 30},
	};
	const threads = [
		{threadId: 'first-hidden', lastUpdated: 1, starred: false},
		{threadId: 'last-hidden-starred', lastUpdated: 1, starred: true},
		{threadId: 'later-hidden-starred', lastUpdated: 1, starred: true},
	];

	assert.deepEqual(sortThreadIds(hideUntilJson, threads), ['later-hidden-starred', 'last-hidden-starred', 'first-hidden']);
});

test('starred "when I have time" threads sort before unstarred ones', () => {
	const hideUntilJson = {
		plain: {type: 'when-i-have-time', hiddenOn: 100},
		starred: {type: 'when-i-have-time', hiddenOn: 100},
	};
	const threads = [
		{threadId: 'plain', lastUpdated: 1, starred: false},
		{threadId: 'starred', lastUpdated: 1, starred: true},
	];

	assert.deepEqual(sortThreadIds(hideUntilJson, threads), ['starred', 'plain']);
	assert.deepEqual(sortThreadIds(hideUntilJson, threads.toReversed()), ['starred', 'plain']);
});

test('a star does not lift a thread out of its section', () => {
	const hideUntilJson = {
		'expired-starred': {type: 'timestamp', value: 50, hiddenOn: 10},
		'deferred-starred': {type: 'when-i-have-time', hiddenOn: 10},
	};
	const threads = [
		{threadId: 'deferred-starred', lastUpdated: 1, starred: true},
		{threadId: 'expired-starred', lastUpdated: 1, starred: true},
		{threadId: 'fresh', lastUpdated: 500, starred: false},
	];

	assert.deepEqual(sortThreadIds(hideUntilJson, threads), ['fresh', 'expired-starred', 'deferred-starred']);
});

test('a snoozed thread sorts before a "when I have time" one', () => {
	// Filtering out snoozes that are still hidden is the caller's job.
	const threads = [
		{threadId: 'a', lastUpdated: 1, starred: false},
		{threadId: 'b', lastUpdated: 2, starred: false},
	];
	const expected = ['a', 'b'];

	assert.deepEqual(sortThreadIds({
		a: {type: 'timestamp', value: 10, hiddenOn: 3},
		b: {type: 'when-i-have-time', hiddenOn: 4},
	}, threads), expected);
	assert.deepEqual(sortThreadIds({
		a: {type: 'timestamp', value: 10, hiddenOn: 3},
		b: {type: 'when-i-have-time', hiddenOn: 4},
	}, threads.toReversed()), expected);
});

test('a never-hidden thread sorts before a "when I have time" one', () => {
	// Even though the deferred one was updated more recently.
	const threads = [
		{threadId: 'a', lastUpdated: 1, starred: false},
		{threadId: 'b', lastUpdated: 2, starred: false},
	];
	const expected = ['a', 'b'];

	assert.deepEqual(sortThreadIds({
		b: {type: 'when-i-have-time', hiddenOn: 4},
	}, threads), expected);
	assert.deepEqual(sortThreadIds({
		b: {type: 'when-i-have-time', hiddenOn: 4},
	}, threads.toReversed()), expected);
});

test('snoozed threads sort by how long ago they were hidden', () => {
	// a was hidden before b, so it is nearer the top to prompt the user.
	const threads = [
		{threadId: 'a', lastUpdated: 1, starred: false},
		{threadId: 'b', lastUpdated: 2, starred: false},
	];
	const expected = ['a', 'b'];

	assert.deepEqual(sortThreadIds({
		a: {type: 'timestamp', value: 5, hiddenOn: 3},
		b: {type: 'timestamp', value: 6, hiddenOn: 4},
	}, threads), expected);
	assert.deepEqual(sortThreadIds({
		a: {type: 'timestamp', value: 5, hiddenOn: 3},
		b: {type: 'timestamp', value: 6, hiddenOn: 4},
	}, threads.toReversed()), expected);
});

test('a snoozed thread updated since sorts before one that was not', () => {
	// a was hidden longer ago, but b got a new message.
	const threads = [
		{threadId: 'a', lastUpdated: 1, starred: false},
		{threadId: 'b', lastUpdated: 4, starred: false},
	];
	const expected = ['b', 'a'];

	assert.deepEqual(sortThreadIds({
		a: {type: 'timestamp', value: 5, hiddenOn: 2},
		b: {type: 'timestamp', value: 6, hiddenOn: 3},
	}, threads), expected);
	assert.deepEqual(sortThreadIds({
		a: {type: 'timestamp', value: 5, hiddenOn: 2},
		b: {type: 'timestamp', value: 6, hiddenOn: 3},
	}, threads.toReversed()), expected);
});

test('a snoozed thread with a newer message sorts as a new thread', () => {
	// So it is placed by recency against a never-hidden one.
	const threads = [
		{threadId: 'a', lastUpdated: 3, starred: false},
		{threadId: 'b', lastUpdated: 2, starred: false},
	];
	const expected = ['a', 'b'];

	assert.deepEqual(sortThreadIds({
		a: {type: 'timestamp', value: 4, hiddenOn: 1},
	}, threads), expected);
	assert.deepEqual(sortThreadIds({
		a: {type: 'timestamp', value: 4, hiddenOn: 1},
	}, threads.toReversed()), expected);
});

test('a never-hidden thread sorts before a snoozed one without a newer message', () => {
	// a has had nothing new since it was hidden.
	const threads = [
		{threadId: 'a', lastUpdated: 1, starred: false},
		{threadId: 'b', lastUpdated: 3, starred: false},
	];
	const expected = ['b', 'a'];

	assert.deepEqual(sortThreadIds({
		a: {type: 'timestamp', value: 4, hiddenOn: 2},
	}, threads), expected);
	assert.deepEqual(sortThreadIds({
		a: {type: 'timestamp', value: 4, hiddenOn: 2},
	}, threads.toReversed()), expected);
});

test('never-hidden threads sort by most recent update', () => {
	// Newest first.
	const threads = [
		{threadId: 'a', lastUpdated: 1, starred: false},
		{threadId: 'b', lastUpdated: 3, starred: false},
	];
	const expected = ['b', 'a'];

	assert.deepEqual(sortThreadIds({}, threads), expected);
	assert.deepEqual(sortThreadIds({}, threads.toReversed()), expected);
});

test('a snooze recorded without hiddenOn, with a string value, is visible once it expires', () => {
	const hideUntilJson = {old: {type: 'timestamp', value: '1'}};
	const hideUntil = new HideUntilData(hideUntilJson).get({threadId: 'old', lastUpdated: 2, lastReceived: 2});

	assert.equal(visibilityOf(hideUntil, {lastUpdated: 2, lastReceived: 2}, 3), 'visible');
});

const CANDIDATE_IDS = Array.from({length: 50}, (_, i) => `18c2f0a1b2c3d4${i.toString(16).padStart(2, '0')}`);
const ALL_DEFERRED = Object.fromEntries(CANDIDATE_IDS.map((id) => [id, {type: 'when-i-have-time', hiddenOn: 100}]));

function shuffledAt(now, threadIds = CANDIDATE_IDS, starredIds = []) {
	const threads = threadIds.map((threadId) => ({threadId, lastUpdated: 1, starred: starredIds.includes(threadId)}));
	return threads.toSorted(new HideUntilData(ALL_DEFERRED).comparator(now)).map((thread) => thread.threadId);
}

test('"when I have time" threads keep one order within an hour, whatever order they arrive in', () => {
	const order = shuffledAt(NOW);

	assert.deepEqual(shuffledAt(NOW, CANDIDATE_IDS.toReversed()), order);
	assert.deepEqual(shuffledAt(NOW + HOUR - 1, [...CANDIDATE_IDS.slice(17), ...CANDIDATE_IDS.slice(0, 17)]), order);
});

test('"when I have time" threads are reshuffled each hour', () => {
	const orders = Array.from({length: 24}, (_, hour) => shuffledAt(NOW + hour * HOUR).join());

	assert.equal(new Set(orders).size, orders.length);
});

test('every "when I have time" thread reaches the first 10 within a few days', () => {
	const seen = new Set(Array.from({length: 72}, (_, hour) => shuffledAt(NOW + hour * HOUR).slice(0, 10)).flat());

	assert.deepEqual([...seen].toSorted(), CANDIDATE_IDS);
});

test('starred "when I have time" threads lead the shuffle in every hour', () => {
	const starredIds = [CANDIDATE_IDS[7], CANDIDATE_IDS[31]];

	for (const hour of Array.from({length: 24}, (_, i) => i)) {
		const first = shuffledAt(NOW + hour * HOUR, CANDIDATE_IDS, starredIds).slice(0, 2);
		assert.deepEqual(first.toSorted(), starredIds);
	}
});

test('threads that otherwise tie sort the same whatever order they come in', () => {
	const hideUntilJson = {
		snoozedA: {type: 'timestamp', value: 50, hiddenOn: 100},
		snoozedB: {type: 'timestamp', value: 50, hiddenOn: 100},
	};
	const threads = ['newA', 'newB', 'snoozedA', 'snoozedB'].map((threadId) => ({threadId, lastUpdated: 90, starred: false}));

	assert.deepEqual(sortThreadIds(hideUntilJson, threads), sortThreadIds(hideUntilJson, threads.toReversed()));
});
