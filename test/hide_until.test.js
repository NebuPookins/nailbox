import test from 'node:test';
import assert from 'node:assert/strict';

import { HideUntilData } from '../models/hide_until.js';

function sortThreadIds(hideUntilJson, threads) {
	return threads.toSorted(new HideUntilData(hideUntilJson).comparator()).map((thread) => thread.threadId);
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

test('threads updated at the same time compare as equal', () => {
	const comparator = new HideUntilData({
		deferred: {type: 'when-i-have-time', hiddenOn: 100},
	}).comparator();
	const deferred = {threadId: 'deferred', lastUpdated: 200};
	const fresh = {threadId: 'fresh', lastUpdated: 200};

	assert.equal(comparator(deferred, fresh), 0);
	assert.equal(comparator(fresh, deferred), 0);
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
