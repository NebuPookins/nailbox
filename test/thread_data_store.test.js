import test from 'node:test';
import assert from 'node:assert/strict';

import { isRetryableError } from '../src/frontend/retry.js';
import { shownThreadIds } from '../src/frontend/thread_data_state.js';
import { threadListViewOf } from '../src/shared/mailbox.js';
import { downloadHarness, failed, ok, sized, threadData } from './support/thread_data_fixtures.js';
import { bundle, mailbox, NOW, thread } from './support/mailbox_fixtures.js';

const FIVE = { a: ['a1'], b: ['b1'], c: ['c1'], d: ['d1'], e: ['e1'] };

test('the shown threads are those of the listed rows, bundle members included, in display order', () => {
	const view = threadListViewOf(mailbox(
		[thread('a', { lastUpdated: NOW - 1 }), thread('b', { lastUpdated: NOW - 2 }), thread('c', { lastUpdated: NOW - 3 })],
		{ bundles: [bundle('x', ['b', 'c'])] },
	), NOW, 10);

	assert.deepEqual(shownThreadIds(view), ['a', 'b', 'c']);
});

test('rendering the list downloads nothing until it is done', () => {
	const { store, requested } = downloadHarness(FIVE);

	store.listRendered(['a']);

	assert.deepEqual(requested(), []);
});

test('the shown threads are downloaded in order, at most three at a time', async () => {
	const { render, answer, requested, waiting } = downloadHarness(FIVE);

	await render(['a', 'b', 'c', 'd', 'e']);
	assert.deepEqual(requested(), ['a', 'b', 'c']);

	await answer('b', ok(threadData(['b1'])));
	assert.deepEqual(waiting(), ['a', 'c', 'd']);
});

test('a changed view downloads what is newly shown and drops what no longer is', async () => {
	const { render, answer, requested } = downloadHarness(FIVE);
	await render(['a', 'b', 'c', 'd']);

	await render(['a', 'b', 'c', 'e']);
	await answer('a', ok(threadData(['a1'])));

	assert.deepEqual(requested(), ['a', 'b', 'c', 'e']);
});

test('a downloaded thread is held and not downloaded again', async () => {
	const { store, render, answer, requested } = downloadHarness({ a: ['a1'] });
	await render(['a']);
	await answer('a', ok(threadData(['a1'])));

	await render(['a']);

	assert.deepEqual(store.held('a'), threadData(['a1']));
	assert.deepEqual(requested(), ['a']);
});

test('opening a queued thread fetches it at once, ahead of the queue', async () => {
	const { store, render, answer, requested } = downloadHarness(FIVE);
	await render(['a', 'b', 'c', 'd', 'e']);

	const opened = store.load('e');
	assert.deepEqual(requested(), ['a', 'b', 'c', 'e']);

	await answer('e', ok(threadData(['e1'])));
	assert.deepEqual(await opened, ok(threadData(['e1'])));
});

test('opening a thread that is downloading shares the request', async () => {
	const { store, render, answer, requested } = downloadHarness({ a: ['a1'] });
	await render(['a']);

	const opened = store.load('a');
	await answer('a', ok(threadData(['a1'])));

	assert.deepEqual(requested(), ['a']);
	assert.deepEqual(await opened, ok(threadData(['a1'])));
});

test('a copy is not used once the thread has other messages, or has left the mailbox', async () => {
	const { store, render, answer, setThreads, requested } = downloadHarness({ a: ['a1'] });
	await render(['a']);
	await answer('a', ok(threadData(['a1'])));

	setThreads({ a: ['a1', 'a2'] });
	assert.equal(store.held('a'), null);
	await render(['a']);
	assert.deepEqual(requested(), ['a', 'a']);

	setThreads({});
	assert.equal(store.held('a'), null);
});

test('a download the mailbox disagrees with is not repeated until the mailbox changes', async () => {
	const { store, render, answer, setThreads, advance, requested } = downloadHarness({ a: ['a1'] });
	await render(['a']);
	// The server already has a message the list hasn't heard of.
	await answer('a', ok(threadData(['a1', 'a2'])));
	await render(['a']);
	await advance(60 * 60 * 1000);

	assert.deepEqual(requested(), ['a']);
	assert.equal(store.held('a'), null);

	setThreads({ a: ['a1', 'a2'] });
	assert.deepEqual(store.held('a'), threadData(['a1', 'a2']));
});

test('a failed download is logged and retried after ever longer waits', async (t) => {
	const warn = t.mock.method(console, 'warn', () => {});
	const { render, answer, advance, requested } = downloadHarness({ a: ['a1'] });
	await render(['a']);
	await answer('a', failed(500));

	await render(['a']);
	await advance(4_999);
	assert.equal(requested().length, 1);
	await advance(1);
	assert.equal(requested().length, 2);

	await answer('a', failed(500));
	await advance(9_999);
	assert.equal(requested().length, 2);
	await advance(1);
	assert.equal(requested().length, 3);
	assert.equal(warn.mock.callCount(), 2);
});

test('a thread the server does not have is only asked for again once its messages change', async (t) => {
	t.mock.method(console, 'warn', () => {});
	const { render, answer, advance, setThreads, requested } = downloadHarness({ a: ['a1'] });
	await render(['a']);
	await answer('a', failed(404));

	await render(['a']);
	await advance(24 * 60 * 60 * 1000);
	assert.deepEqual(requested(), ['a']);

	setThreads({ a: ['a1', 'a2'] });
	await render(['a']);
	assert.deepEqual(requested(), ['a', 'a']);
});

test('over budget, a thread no longer shown is given up before the others', async () => {
	const { store, render, answer } = downloadHarness({ a: ['a1'], b: ['b1'], c: ['c1'] }, { budget: 100 });
	await render(['a', 'b']);
	await answer('a', ok(sized(['a1'], 40)));
	await answer('b', ok(sized(['b1'], 40)));

	await render(['b', 'c']);
	await answer('c', ok(sized(['c1'], 40)));

	assert.equal(store.held('a'), null);
	assert.notEqual(store.held('b'), null);
	assert.notEqual(store.held('c'), null);
});

test('over budget among shown threads, downloading ahead does not evict and refetch forever', async () => {
	const { store, render, answer, advance, requested } = downloadHarness({ a: ['a1'], b: ['b1'] }, { budget: 100 });
	await render(['a', 'b']);
	await answer('a', ok(sized(['a1'], 60)));
	await answer('b', ok(sized(['b1'], 60)));

	await render(['a', 'b']);
	await advance(60 * 60 * 1000);

	assert.deepEqual(requested(), ['a', 'b']);
	assert.notEqual(store.held('a'), null);
	assert.equal(store.held('b'), null);
});

test('a thread left out for lack of room is downloaded once there is room', async () => {
	const { store, render, answer, requested } = downloadHarness({ a: ['a1'], b: ['b1'] }, { budget: 100 });
	await render(['a', 'b']);
	await answer('a', ok(sized(['a1'], 60)));
	await answer('b', ok(sized(['b1'], 60)));

	await render(['b']);

	assert.deepEqual(requested(), ['a', 'b', 'b']);
	await answer('b', ok(sized(['b1'], 60)));
	assert.notEqual(store.held('b'), null);
});

test('a thread the user opens makes room for itself by giving up the least recently used', async () => {
	const { store, app, render, answer } = downloadHarness({ a: ['a1'], b: ['b1'], c: ['c1'] }, { budget: 100 });
	await render(['a', 'b']);
	await answer('a', ok(sized(['a1'], 40)));
	await answer('b', ok(sized(['b1'], 40)));
	app.now += 1;
	store.held('a');

	store.load('c');
	await answer('c', ok(sized(['c1'], 40)));

	assert.notEqual(store.held('a'), null);
	assert.equal(store.held('b'), null);
	assert.notEqual(store.held('c'), null);
});

test('a thread too big for the budget is returned but neither held nor downloaded ahead again', async () => {
	const { store, render, answer, advance, requested } = downloadHarness({ a: ['a1'] }, { budget: 100 });
	await render(['a']);
	await answer('a', ok(sized(['a1'], 101)));

	await render(['a']);
	await advance(60 * 60 * 1000);

	assert.equal(store.held('a'), null);
	assert.deepEqual(requested(), ['a']);
});

test('discarding drops what is held and what is still on its way', async (t) => {
	t.mock.method(console, 'info', () => {});
	const { store, render, answer, requested } = downloadHarness({ a: ['a1'], b: ['b1'] });
	await render(['a', 'b']);
	await answer('a', ok(threadData(['a1'])));

	store.discard();
	await answer('b', ok(threadData(['b1'])));

	assert.equal(store.held('a'), null);
	assert.equal(store.held('b'), null);
	assert.deepEqual(requested(), ['a', 'b']);
});

test('nothing is downloaded ahead while inactive, and it resumes afterwards', async () => {
	const { store, app, render, advance, requested } = downloadHarness({ a: ['a1'] });
	app.active = false;

	await render(['a']);
	await advance(60_000);
	assert.deepEqual(requested(), []);

	app.active = true;
	store.resume();
	assert.deepEqual(requested(), ['a']);
});

test('the watched thread is fetched again when the list learns of new messages, without waiting for a slot', async () => {
	const { store, render, answer, setThreads, requested } = downloadHarness(FIVE);
	const heard = [];
	await render(['e']);
	await answer('e', ok(threadData(['e1'])));
	store.watch('e', ['e1'], (data) => heard.push(data));
	await render(['a', 'b', 'c', 'd']);

	setThreads({ ...FIVE, e: ['e1', 'e2'] });
	await render(['a', 'b', 'c', 'd']);
	assert.deepEqual(requested(), ['e', 'a', 'b', 'c', 'e']);

	await answer('e', ok(threadData(['e1', 'e2'])));
	assert.deepEqual(heard, [threadData(['e1', 'e2'])]);
});

test('a thread that is no longer watched is not heard of', async () => {
	const { store, answer } = downloadHarness({ a: ['a1'] });
	const heard = [];
	store.watch('a', ['a1'], (data) => heard.push(data));
	store.refresh('a');

	store.unwatch();
	await answer('a', ok(threadData(['a1'])));

	assert.deepEqual(heard, []);
});

test('a failed background check is logged and leaves the copy held', async (t) => {
	const warn = t.mock.method(console, 'warn', () => {});
	const { store, render, answer, advance, requested } = downloadHarness({ a: ['a1'] });
	await render(['a']);
	await answer('a', ok(threadData(['a1'])));

	store.watch('a', ['a1'], () => assert.fail('nothing was downloaded'));
	store.refresh('a');
	await answer('a', failed(500));
	await advance(60 * 60 * 1000);

	assert.equal(warn.mock.callCount(), 1);
	assert.deepEqual(store.held('a'), threadData(['a1']));
	assert.deepEqual(requested(), ['a', 'a']);
});

test('a forgotten thread is downloaded again', async () => {
	const { store, render, answer, requested } = downloadHarness({ a: ['a1'] });
	await render(['a']);
	await answer('a', ok(threadData(['a1'])));

	store.forget('a');

	assert.equal(store.held('a'), null);
	assert.deepEqual(requested(), ['a', 'a']);
});

test('a download receiving nothing for 30 seconds is aborted and backed off like any failure', async (t) => {
	const warn = t.mock.method(console, 'warn', () => {});
	const { app, render, advance, requested } = downloadHarness({ a: ['a1'] });
	await render(['a']);

	await advance(29_999);
	assert.equal(app.requests[0].signal.aborted, false);
	await advance(1);
	assert.equal(app.requests[0].signal.aborted, true);
	assert.notEqual(warn.mock.callCount(), 0);

	await advance(4_999);
	assert.equal(requested().length, 1);
	await advance(1);
	assert.equal(requested().length, 2);
});

test('stalled downloads give up their slots once they time out', async (t) => {
	t.mock.method(console, 'warn', () => {});
	const { render, advance, waiting } = downloadHarness(FIVE);
	await render(['a', 'b', 'c', 'd', 'e']);

	await advance(30_000);

	// The first of the others; the ones that timed out are waiting out their backoff.
	assert.deepEqual(waiting(), ['d', 'e']);
});

test('the timeout of an opened thread is a failure worth retrying', async (t) => {
	t.mock.method(console, 'warn', () => {});
	const { store, advance } = downloadHarness({ a: ['a1'] });
	const opened = store.load('a');

	await advance(30_000);

	const result = await opened;
	assert.equal(result.ok, false);
	assert.equal(isRetryableError(result.error), true);
});

test('opening a thread whose download has stalled sends a fresh request', async (t) => {
	t.mock.method(console, 'warn', () => {});
	t.mock.method(console, 'info', () => {});
	const { store, render, advance, answerLatest, requested } = downloadHarness({ a: ['a1'] });
	await render(['a']);
	await advance(3_001);

	const opened = store.load('a');
	assert.deepEqual(requested(), ['a', 'a']);
	await answerLatest('a', ok(threadData(['a1'])));

	assert.deepEqual(await opened, ok(threadData(['a1'])));
	assert.deepEqual(store.held('a'), threadData(['a1']));
});

test('a download no older than 3 seconds is shared', async () => {
	const { store, render, advance, requested } = downloadHarness({ a: ['a1'] });
	await render(['a']);
	await advance(3_000);

	store.load('a');

	assert.deepEqual(requested(), ['a']);
});

test('after a fresh request is sent, the slow one is still used if it succeeds first', async (t) => {
	t.mock.method(console, 'warn', () => {});
	const { store, render, advance, answer } = downloadHarness({ a: ['a1'] });
	await render(['a']);
	await advance(10_000);
	const opened = store.load('a');

	await answer('a', ok(threadData(['a1'])));

	assert.deepEqual(await opened, ok(threadData(['a1'])));
});

test('after a fresh request is sent, one of the two failing waits for the other', async (t) => {
	t.mock.method(console, 'warn', () => {});
	const { store, render, advance, answer, answerLatest } = downloadHarness({ a: ['a1'] });
	await render(['a']);
	await advance(10_000);
	const opened = store.load('a');

	await answerLatest('a', failed(500));
	await answer('a', ok(threadData(['a1'])));

	assert.deepEqual(await opened, ok(threadData(['a1'])));
});

test('a fresh request bypasses the browser cache, and its success aborts the stalled one', async (t) => {
	t.mock.method(console, 'warn', () => {});
	t.mock.method(console, 'info', () => {});
	const { app, store, render, advance, answerLatest } = downloadHarness({ a: ['a1'] });
	await render(['a']);
	await advance(3_001);

	store.load('a');
	assert.deepEqual(app.requests.map((request) => request.cache), ['default', 'no-store']);
	assert.equal(app.requests[0].signal.aborted, false);

	await answerLatest('a', ok(threadData(['a1'])));
	assert.equal(app.requests[0].signal.aborted, true);
});

const TEN = Object.fromEntries('abcdefghij'.split('').map((id) => [id, [`${id}1`]]));

/** Answers the oldest waiting download with a thread of `size` characters until none waits. */
async function answerAll({ waiting, answer }, sizeFor) {
	while (waiting().length > 0) {
		const [threadId] = waiting();
		await answer(threadId, ok(sized([`${threadId}1`], sizeFor(threadId))));
	}
}

test('once the budget is full, the threads further down are not downloaded just to be thrown away', async () => {
	const harness = downloadHarness(TEN, { budget: 100 });

	await harness.render(Object.keys(TEN));
	await answerAll(harness, () => 60);

	assert.deepEqual(harness.requested(), ['a', 'b', 'c', 'd']);
});

test('a thread bigger than the whole budget does not stop those after it', async () => {
	const harness = downloadHarness(FIVE, { budget: 100 });

	await harness.render(Object.keys(FIVE));
	await answerAll(harness, (threadId) => (threadId === 'a' ? 101 : 10));

	assert.deepEqual(harness.requested(), ['a', 'b', 'c', 'd', 'e']);
});

test('downloading resumes when room appears', async () => {
	const harness = downloadHarness(TEN, { budget: 100 });
	await harness.render(Object.keys(TEN));
	await answerAll(harness, () => 60);

	await harness.render(Object.keys(TEN).slice(1));
	await answerAll(harness, () => 30);

	// Those left out are fetched again, then the next ones until the budget is found full again.
	assert.deepEqual(harness.requested().slice(4), ['b', 'c', 'd', 'e', 'f', 'g']);
	assert.ok(['b', 'c', 'd'].every((threadId) => harness.store.held(threadId) !== null));
});

test('forgetting a thread aborts its running download before asking again', async () => {
	const { app, store, render } = downloadHarness({ a: ['a1'] });
	await render(['a']);

	store.forget('a');

	assert.deepEqual(app.requests.map((request) => request.signal.aborted), [true, false]);
});

test('a download that keeps receiving data is not timed out', async () => {
	const { app, store, render, advance, progress, answer } = downloadHarness({ a: ['a1'] });
	await render(['a']);

	for (let i = 0; i < 5; i++) {
		await advance(20_000);
		await progress('a');
	}
	assert.equal(app.requests[0].signal.aborted, false);
	await answer('a', ok(threadData(['a1'])));

	assert.deepEqual(store.held('a'), threadData(['a1']));
});

test('a download whose data stops arriving is aborted 30 seconds after the last of it', async (t) => {
	t.mock.method(console, 'warn', () => {});
	const { app, store, advance, progress } = downloadHarness({ a: ['a1'] });
	const opened = store.load('a');
	await advance(20_000);
	await progress('a');

	await advance(29_999);
	assert.equal(app.requests[0].signal.aborted, false);
	await advance(1);

	assert.equal(app.requests[0].signal.aborted, true);
	assert.equal((await opened).ok, false);
});

test('opening a thread whose slow download is still receiving data shares the request', async () => {
	const { store, render, advance, progress, requested } = downloadHarness({ a: ['a1'] });
	await render(['a']);
	await advance(10_000);
	await progress('a');
	await advance(3_000);

	store.load('a');

	assert.deepEqual(requested(), ['a']);
});

test('of two racing requests, the latest data of either tells whether they are stalled', async (t) => {
	t.mock.method(console, 'warn', () => {});
	const { store, render, advance, progress, requested } = downloadHarness({ a: ['a1'] });
	await render(['a']);
	await advance(3_001);
	store.load('a');
	await advance(10_000);
	await progress('a');

	store.load('a');
	assert.equal(requested().length, 2);

	await advance(3_001);
	store.load('a');
	assert.equal(requested().length, 3);
});

test('progress reported once a request has ended leaves no timer behind', async (t) => {
	t.mock.method(console, 'warn', () => {});
	const { app, store, render, answer, advance } = downloadHarness({ a: ['a1'] });
	await render(['a']);
	const [first] = app.requests;
	await answer('a', ok(threadData(['a1'])));
	first.onProgress();
	assert.deepEqual(app.timers, []);

	store.refresh('a');
	await advance(30_000);
	const waitingToRetry = [...app.timers];
	app.requests[1].onProgress();

	assert.deepEqual(app.timers, waitingToRetry);
});

test('a cancelled request leaves no timer behind', async () => {
	const { app, store, render } = downloadHarness({ a: ['a1'] });
	await render(['a']);
	const [first] = app.requests;

	store.forget('a');
	first.onProgress();

	// Only that of the download sent in its place.
	assert.equal(app.timers.length, 1);
});

test('the open thread is retried after its backoff even when it is not a listed row', async (t) => {
	t.mock.method(console, 'warn', () => {});
	const { store, answer, advance, requested } = downloadHarness({ a: ['a1', 'a2'] });
	const heard = [];
	store.watch('a', ['a1'], (data) => heard.push(data));
	await advance(0);
	await answer('a', failed(500));

	await advance(4_999);
	assert.equal(requested().length, 1);
	await advance(1);
	assert.equal(requested().length, 2);
	await answer('a', ok(threadData(['a1', 'a2'])));

	assert.deepEqual(heard, [threadData(['a1', 'a2'])]);
});

test('whoever waits for the request that loses a race gets what the winner brought', async (t) => {
	t.mock.method(console, 'warn', () => {});
	t.mock.method(console, 'info', () => {});
	const { store, advance, answerLatest, requested } = downloadHarness({ a: ['a1'] });
	const heard = [];
	const first = store.load('a');
	await advance(3_001);
	const second = store.load('a');
	store.watch('a', [], (data) => heard.push(data));

	await answerLatest('a', ok(threadData(['a1'])));

	assert.deepEqual(await first, ok(threadData(['a1'])));
	assert.deepEqual(await second, ok(threadData(['a1'])));
	assert.deepEqual(heard, [threadData(['a1'])]);
	assert.equal(requested().length, 2);
});

test('when a third request wins, those waiting for the earlier ones get what it brought', async (t) => {
	t.mock.method(console, 'warn', () => {});
	t.mock.method(console, 'info', () => {});
	const { app, store, advance, answerLatest } = downloadHarness({ a: ['a1'] });
	const first = store.load('a');
	await advance(3_001);
	const second = store.load('a');
	await advance(3_001);
	const third = store.load('a');

	await answerLatest('a', ok(threadData(['a1'])));

	for (const opened of [first, second, third]) {
		assert.deepEqual(await opened, ok(threadData(['a1'])));
	}
	assert.deepEqual(app.requests.slice(0, 2).map((request) => request.signal.aborted), [true, true]);
});

test('forgetting a thread the user is waiting for gives them the download sent in its place', async (t) => {
	t.mock.method(console, 'info', () => {});
	const { app, store, answer, requested } = downloadHarness({ a: ['a1'] });
	const opened = store.load('a');

	store.forget('a');
	assert.deepEqual(app.requests.map((request) => request.signal.aborted), [true, false]);
	await answer('a', ok(threadData(['a1'], { inInbox: false })));

	assert.deepEqual(await opened, ok(threadData(['a1'], { inInbox: false })));
	assert.deepEqual(store.held('a'), threadData(['a1'], { inInbox: false }));
	assert.equal(requested().length, 2);
});

test('forgetting a racing download gives its waiters the download sent in its place', async (t) => {
	t.mock.method(console, 'warn', () => {});
	t.mock.method(console, 'info', () => {});
	const { app, store, advance, answer } = downloadHarness({ a: ['a1'] });
	const first = store.load('a');
	await advance(3_001);
	const second = store.load('a');

	store.forget('a');
	await answer('a', ok(threadData(['a1'])));

	assert.deepEqual(await first, ok(threadData(['a1'])));
	assert.deepEqual(await second, ok(threadData(['a1'])));
	assert.deepEqual(app.requests.map((request) => request.signal.aborted), [true, true, false]);
});
