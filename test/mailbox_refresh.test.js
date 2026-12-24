/** A mailbox request that hangs must not leave the list stale. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createCoalescedRefresh, fetchMailboxUnlessStalled, MAILBOX_NO_DATA_TIMEOUT_MS } from '../src/frontend/mailbox_refresh.js';
import { quiet, settle } from './support/async.js';

/** Refreshes whose loads run until finished or aborted. */
function refreshes() {
	const loads = [];
	const handle = () => ({ update() {} });
	const refresher = createCoalescedRefresh({
		load: (_handle, signal) => new Promise((resolve) => {
			loads.push({ signal, finish: resolve });
			signal.addEventListener('abort', () => resolve());
		}),
		silentHandle: handle,
	});
	return { loads, refresher, refresh: () => refresher.refresh(handle()) };
}

test('a refresh asked for while one runs follows it', async () => {
	const { loads, refresh } = refreshes();
	void refresh();
	await refresh();
	await refresh();
	assert.equal(loads.length, 1);

	loads[0].finish();
	await settle();

	assert.equal(loads.length, 2);
	assert.equal(loads[0].signal.aborted, false);
});

test('a refresh from before an outage is aborted and replaced, and both end', async () => {
	const { loads, refresher, refresh } = refreshes();
	const first = refresh();

	refresher.outage();
	const second = refresh();

	assert.equal(loads[0].signal.aborted, true);
	assert.equal(loads.length, 2);
	await first;
	assert.equal(refresher.isRunning(), true);
	loads[1].finish();
	await second;
	assert.equal(refresher.isRunning(), false);
});

test('an abandoned refresh is aborted and not followed by another', async () => {
	const { loads, refresher, refresh } = refreshes();
	const first = refresh();
	await refresh();

	refresher.abandon();
	await first;

	assert.equal(loads[0].signal.aborted, true);
	assert.equal(loads.length, 1);
});

/** A request that answers only when told to. */
function request(t) {
	quiet(t);
	let timers = [];
	let now = 0;
	const sent = {};
	const abort = new AbortController();
	const answer = fetchMailboxUnlessStalled((options) => new Promise((resolve) => {
		Object.assign(sent, options, { resolve });
	}), {
		signal: abort.signal,
		setTimer: (callback, delayMs) => {
			const timer = { callback, at: now + delayMs };
			timers = [...timers, timer];
			return () => { timers = timers.filter((other) => other !== timer); };
		},
	});
	const advance = (ms) => {
		now += ms;
		const due = timers.filter(({ at }) => at <= now);
		timers = timers.filter(({ at }) => at > now);
		due.forEach(({ callback }) => callback());
	};
	return { sent, abort, answer, advance };
}

test('a request that keeps receiving data is not given up on, however long it takes', async (t) => {
	const { sent, answer, advance } = request(t);
	const result = { ok: true, value: {} };

	[1, 2, 3].forEach(() => { advance(MAILBOX_NO_DATA_TIMEOUT_MS - 1); sent.onProgress(); });
	sent.resolve(result);

	assert.deepEqual(await answer, { kind: 'answered', result });
});

test('a request that receives nothing for too long is aborted', async (t) => {
	const { sent, answer, advance } = request(t);

	advance(MAILBOX_NO_DATA_TIMEOUT_MS);

	assert.deepEqual(await answer, { kind: 'stalled' });
	assert.equal(sent.signal.aborted, true);
});

test('a request its caller aborts is aborted', async (t) => {
	const { sent, abort, answer } = request(t);

	abort.abort();

	assert.deepEqual(await answer, { kind: 'abandoned' });
	assert.equal(sent.signal.aborted, true);
});
