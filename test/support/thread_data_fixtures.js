/** Builders for downloaded threads, and a store run against a fake server and clock. */
import { createSavedMail } from '../../src/frontend/saved_mail.js';
import { createThreadDataStore } from '../../src/frontend/thread_data_store.js';
import { settle } from './async.js';
import { mailbox, NOW, thread } from './mailbox_fixtures.js';

export function message(messageId, overrides = {}) {
	return {
		messageId,
		deleted: false,
		from: [{ name: 'Sender', email: 'sender@example.com' }],
		senderVerification: 'verified',
		to: [],
		date: NOW,
		body: { html: `<p>${messageId}</p>`, plainText: messageId },
		wordcount: 1,
		timeToReadSeconds: 1,
		attachments: [],
		...overrides,
	};
}

export function threadData(messageIds, overrides = {}) {
	return { messages: messageIds.map((id) => message(id)), inInbox: true, replyMessageIds: [], ...overrides };
}

/** A download of messageIds whose bodies add up to `size` characters. */
export function sized(messageIds, size) {
	return {
		...threadData(messageIds),
		messages: messageIds.map((id, index) => message(id, { body: { html: 'x'.repeat(index === 0 ? size : 0), plainText: '' } })),
	};
}

export const ok = (value) => ({ ok: true, value });

export const failed = (status) => ({ ok: false, error: Object.assign(new Error(`status ${status}`), { status }) });

/** Where nothing can be saved. */
const nowhere = () => createSavedMail({ storage: null, setTimer: () => () => {}, persist: async () => false }).threads;

/**
 * The fake server holds requests until answer() is called, which answers the
 * oldest one waiting for the thread. As with fetch, an aborted request fails.
 * Each thread of the mailbox has the message ids given in `threads`.
 */
export function downloadHarness(threads, { budget, saved = nowhere(), diskBudget, further = [] } = {}) {
	const app = { now: NOW, active: true, offline: false, stalls: 0, further, requests: [], timers: [] };
	let facts;
	const setThreads = (next) => {
		facts = mailbox(Object.entries(next).map(([threadId, messageIds]) => thread(threadId, { messageIds })));
	};
	setThreads(threads);
	const store = createThreadDataStore({
		fetchThreadData: (threadId, { signal, cache, onProgress }) => new Promise((resolve) => {
			app.requests.push({ threadId, signal, cache, onProgress, resolve, answered: false });
			signal.addEventListener('abort', () => resolve({ ok: false, error: new TypeError('The request was aborted') }));
		}),
		mailbox: () => facts,
		isActive: () => app.active,
		now: () => app.now,
		setTimer: (callback, delayMs) => {
			const timer = { callback, at: app.now + delayMs };
			app.timers = [...app.timers, timer];
			return () => { app.timers = app.timers.filter((other) => other !== timer); };
		},
		budget,
		saved,
		diskBudget,
		furtherThreadIds: () => app.further,
		isOffline: () => app.offline,
		onStalled: () => { app.stalls += 1; },
	});

	/** Lets time pass, firing the timers that come due. */
	async function advance(ms) {
		const until = app.now + ms;
		for (;;) {
			const due = app.timers.filter((timer) => timer.at <= until).sort((a, b) => a.at - b.at)[0];
			if (due === undefined) {
				break;
			}
			app.timers = app.timers.filter((timer) => timer !== due);
			app.now = Math.max(app.now, due.at);
			due.callback();
			await settle();
		}
		app.now = until;
		await settle();
	}

	const waiting = () => app.requests.filter((request) => !request.answered && !request.signal.aborted);

	async function answer(threadId, result, pick = (matching) => matching[0]) {
		const request = pick(waiting().filter((one) => one.threadId === threadId));
		if (request === undefined) {
			throw new Error(`Nothing is waiting for ${threadId}`);
		}
		request.answered = true;
		request.resolve(result);
		await settle();
	}

	/** Some of the response to the oldest, or with `pick` another, waiting request arrives. */
	async function progress(threadId, pick = (matching) => matching[0]) {
		pick(waiting().filter((one) => one.threadId === threadId)).onProgress();
		await settle();
	}

	return {
		store,
		app,
		progress,
		setThreads,
		advance,
		answer,
		/** Answers the latest request for the thread rather than the oldest. */
		answerLatest: (threadId, result) => answer(threadId, result, (matching) => matching.at(-1)),
		requested: () => app.requests.map((request) => request.threadId),
		waiting: () => waiting().map((request) => request.threadId),
		/** Renders the list and lets the downloads it leads to start. */
		async render(threadIds) {
			store.listRendered(threadIds);
			await advance(0);
		},
	};
}
