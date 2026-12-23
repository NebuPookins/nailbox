import test from 'node:test';
import assert from 'node:assert/strict';

import { mailboxView, mailboxWindow } from '../src/shared/mailbox.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = 500_000 * HOUR + 1234;

/** mulberry32: a small seeded generator, so a failing mailbox can be rebuilt. */
function randomFrom(seed) {
	let state = seed;
	const next = () => {
		state = (state + 0x6d2b79f5) | 0;
		const mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		const remixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((remixed ^ (remixed >>> 14)) >>> 0) / 4294967296;
	};
	const below = (limit) => Math.floor(next() * limit);
	return { below, chance: (probability) => next() < probability, pick: (values) => values[below(values.length)] };
}

function thread(threadId, overrides = {}) {
	return {
		threadId,
		senders: [{ name: 'Someone', email: 'someone@example.com' }],
		receivers: [],
		lastUpdated: NOW - HOUR,
		subject: 'Hello',
		snippet: null,
		messageIds: [`m${threadId}`],
		labelIds: ['INBOX'],
		totalTimeToReadSeconds: 10,
		recentMessageReadTimeSeconds: 5,
		followUp: { kind: 'untracked' },
		...overrides,
	};
}

function rule(name, priority, sortType, type, value) {
	return { name, priority, sortType, conditions: [{ type, value }] };
}

const RULES = {
	rules: [
		rule('Work', 10, 'mostRecent', 'sender_email', '@work.com'),
		rule('Quick', 20, 'shortest', 'subject', 'news'),
		rule('Urgent', 20, 'mostRecent', 'subject', 'urgent'),
		rule('Boss', 30, 'shortest', 'sender_name', 'Boss'),
	],
};

function randomFollowUp(random) {
	const raiseAt = NOW + (random.below(40) - 20) * DAY;
	switch (random.below(10)) {
		case 0: return { kind: 'replied', raiseAt };
		case 1: return { kind: 'waiting', raiseAt, hiddenUntilRaised: false };
		case 2: return { kind: 'waiting', raiseAt, hiddenUntilRaised: true };
		default: return { kind: 'untracked' };
	}
}

function randomHideUntil(random, lastUpdated) {
	// Sometimes before the latest update, which undoes the hiding.
	const hiddenOn = lastUpdated + (random.below(20) - 4) * HOUR;
	return random.chance(0.4)
		? { type: 'when-i-have-time', hiddenOn }
		: { type: 'timestamp', value: NOW + (random.below(40) - 20) * DAY, hiddenOn };
}

function randomMailbox(seed) {
	const random = randomFrom(seed);
	const threads = Array.from({ length: 300 + random.below(400) }, (_, index) => thread(`t${index}`, {
		senders: [random.pick([
			{ name: 'Boss', email: 'boss@work.com' },
			{ name: 'Colleague', email: 'colleague@work.com' },
			{ name: 'Boss', email: 'boss@home.com' },
			{ name: 'Friend', email: 'friend@example.com' },
		])],
		subject: random.pick(['Hello', 'news', 'urgent', 'urgent news', 'Lunch']),
		// Coarse, so that some threads tie.
		lastUpdated: NOW - random.below(500) * HOUR,
		labelIds: [...(random.chance(0.85) ? ['INBOX'] : []), ...(random.chance(0.08) ? ['STARRED'] : [])],
		totalTimeToReadSeconds: random.below(60),
		followUp: randomFollowUp(random),
	}));
	const hideUntils = Object.fromEntries(threads
		.filter(() => random.chance(0.35))
		.map((hidden) => [hidden.threadId, randomHideUntil(random, hidden.lastUpdated)]));
	const bundleSize = 2 + random.below(3);
	const bundles = Array.from({ length: 5 + random.below(30) }, (_, index) => ({
		bundleId: `b${index}`,
		// Members far apart in the list, and one that isn't cached.
		threadIds: [
			...Array.from({ length: bundleSize }, (_, member) => `t${index * 7 + member * 97}`),
			...(random.chance(0.2) ? [`gone${index}`] : []),
		],
		createdAt: NOW - DAY,
	}));
	return { threads, hideUntils, bundles, groupingRules: RULES };
}

test('a windowed mailbox is smaller but gives the same view as the whole one', () => {
	for (let seed = 1; seed <= 60; seed += 1) {
		const mailbox = randomMailbox(seed);
		const itemsPerGroup = seed % 2 === 0 ? 10 : 13;

		const window = mailboxWindow(mailbox, NOW, { itemsPerGroup, lookaheadMs: seed % 3 === 0 ? 0 : DAY });

		assert.ok(window.threads.length < mailbox.threads.length, `seed ${seed}: nothing was cut`);
		assert.deepEqual(mailboxView(window, NOW, 10), mailboxView(mailbox, NOW, 10), `seed ${seed}`);
		assert.deepEqual(mailboxView(window, NOW, itemsPerGroup), mailboxView(mailbox, NOW, itemsPerGroup), `seed ${seed}`);
	}
});

test('groups that tie on their first item keep their order when the mailbox is windowed', () => {
	const groupingRules = {
		rules: [
			rule('First', 10, 'mostRecent', 'subject', 'first'),
			rule('Second', 10, 'mostRecent', 'subject', 'second'),
		],
	};
	const firsts = Array.from({ length: 20 }, (_, index) => thread(`a${index}`, { subject: 'first', lastUpdated: NOW - 10 - index }));
	const mailbox = {
		// The least relevant "First" thread comes before any "Second" one.
		threads: [
			firsts.at(-1),
			thread('second', { subject: 'second', lastUpdated: NOW - 5 }),
			...firsts.slice(0, -1),
			// Both groups' top item is this bundle.
			thread('bundled1', { subject: 'first', lastUpdated: NOW }),
			thread('bundled2', { subject: 'second', lastUpdated: NOW }),
		],
		hideUntils: {},
		bundles: [{ bundleId: 'b', threadIds: ['bundled1', 'bundled2'], createdAt: NOW }],
		groupingRules,
	};

	const window = mailboxWindow(mailbox, NOW, { itemsPerGroup: 10, lookaheadMs: 0 });

	assert.ok(window.threads.length < mailbox.threads.length);
	assert.deepEqual(mailboxView(window, NOW, 10), mailboxView(mailbox, NOW, 10));
});

/** Far more new threads than a window of 10 holds, all newer than `others`. */
function crowded(others, { hideUntils = {}, groupingRules = RULES } = {}) {
	const newer = Array.from({ length: 50 }, (_, index) => thread(`new${index}`, { lastUpdated: NOW - index }));
	return { threads: [...newer, ...others], hideUntils, bundles: [], groupingRules };
}

function shownIn(mailbox, now, label) {
	return mailboxView(mailbox, now, 10).find((group) => group.label === label)?.items.map((item) => item.threadId) ?? [];
}

const WINDOW = { itemsPerGroup: 10, lookaheadMs: 7 * DAY };

test('a snooze expiring within the lookahead shows in the windowed mailbox once it expires', () => {
	const bill = thread('bill', { subject: 'news', lastUpdated: NOW - 2 * DAY });
	const window = mailboxWindow(crowded([bill], {
		hideUntils: { bill: { type: 'timestamp', value: NOW + 3 * DAY, hiddenOn: NOW - DAY } },
	}), NOW, WINDOW);

	assert.deepEqual(shownIn(window, NOW, 'Quick'), []);
	assert.deepEqual(shownIn(window, NOW + 3 * DAY + 1, 'Quick'), ['bill']);
});

test('a reminder coming due within the lookahead is raised in the windowed mailbox', () => {
	const followUp = { kind: 'waiting', raiseAt: NOW + 3 * DAY, hiddenUntilRaised: false };
	const window = mailboxWindow(crowded([
		thread('archived', { labelIds: ['SENT'], followUp }),
		// In the inbox, but too old to make the top of its group.
		thread('buried', { lastUpdated: NOW - 9 * DAY, followUp }),
	]), NOW, WINDOW);

	assert.deepEqual(shownIn(window, NOW, 'Awaiting reply'), []);
	assert.deepEqual(shownIn(window, NOW + 3 * DAY, 'Awaiting reply').toSorted(), ['archived', 'buried']);
});
