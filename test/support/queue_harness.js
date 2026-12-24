/** A real action queue and thread list over memory storage, a fake API and a fake clock. */
import { createActionQueue } from '../../src/frontend/action_queue.js';
import { createSavedMail } from '../../src/frontend/saved_mail.js';
import { createThreadActionController } from '../../src/frontend/thread_action_controller.js';
import { createThreadListStore } from '../../src/frontend/thread_list_store.js';
import { mailboxView } from '../../src/shared/mailbox.js';
import { settle } from './async.js';
import { bundle, mailbox, NOW, rowIds, thread } from './mailbox_fixtures.js';
import { memoryStorage } from './memory_storage.js';

export const ME = 'me@example.com';
export const FACTS = mailbox(
	[thread('a'), thread('b'), thread('c'), thread('d'), thread('e'), thread('f'), thread('t1'), thread('t2')],
	{ bundles: [bundle('g', ['t1', 't2'])] },
);

export const ok = (value = null) => ({ ok: true, value });
export const unreachable = () => ({ ok: false, error: Object.assign(new TypeError('Failed to fetch'), { unreachable: true }) });
export const refused = (status, message, code) => ({ ok: false, error: Object.assign(new Error(message), { status }, code === undefined ? {} : { code }) });

export async function flush() {
	for (let turn = 0; turn < 10; turn++) {
		await settle();
	}
}

/** A lock that several queues can share. */
export function sharedLock() {
	let held = Promise.resolve();
	return (work) => {
		const result = held.then(work);
		held = result.catch(() => {});
		return result;
	};
}

const SUCCESSES = {
	moveThreadToLabel: (threadId, labelId) => ok({ addedLabelIds: [labelId] }),
	markNotARealReply: (threadId, messageIds) => ok({ messageIds }),
	archiveBundle: (bundleId, seen) => ok({ threadIds: Object.keys(seen), skippedThreadIds: [], failedThreadIds: [], retryableThreadIds: [], alreadyOutThreadIds: [] }),
	addLabelToBundle: (bundleId, labelId, seen) => ok({ threadIds: Object.keys(seen), skippedThreadIds: [], failedThreadIds: [], retryableThreadIds: [], alreadyOutThreadIds: [] }),
};

/**
 * app.respond(name, args) answers a request; undefined means success, and a
 * promise holds the request open.
 */
export function queueHarness({ storage = memoryStorage(), offline = false, lock = sharedLock(), restored = null, facts = FACTS, hasStorage = true } = {}) {
	const app = { now: NOW, offline, account: { address: ME, status: 'confirmed' }, timers: [], respond: () => undefined, renders: 0 };
	const calls = [];
	/** The account each request was meant for. */
	const accounts = [];
	const events = [];
	const announcements = [];
	const appApi = new Proxy({}, {
		get: (target, name) => async (...args) => {
			calls.push([name, ...args]);
			return await app.respond(name, args) ?? (SUCCESSES[name] ?? (() => ok()))(...args);
		},
	});
	const savedMail = createSavedMail({ storage: hasStorage ? storage : null, setTimer: () => () => {}, persist: async () => true });
	const threadList = createThreadListStore({ now: () => app.now, render: () => { app.renders += 1; } });
	const queue = createActionQueue({
		apiFor: (account) => { accounts.push(account); return appApi; },
		threadList,
		storage: savedMail.queue,
		account: () => app.account,
		isOffline: () => app.offline,
		now: () => app.now,
		setTimer: (callback, delayMs) => {
			const timer = { callback, at: app.now + delayMs };
			app.timers = [...app.timers, timer];
			return () => { app.timers = app.timers.filter((other) => other !== timer); };
		},
		withLock: lock,
		notifyOtherTabs() {},
	});
	queue.onEvent((event) => events.push(event));
	const messengerGetter = () => ({
		error: (message) => announcements.push({ type: 'error', message }),
		info(message) {
			announcements.push({ type: 'info', message });
			const handle = announcements.length;
			return { update: (update) => announcements.push({ ...update, handle }) };
		},
	});
	const actions = createThreadActionController({ queue, messengerGetter, threadList, refreshThreadList() {}, forgetThreadData() {} });
	if (restored !== null) {
		threadList.snapshotRestored(restored.mailbox, restored.savedAt);
	} else {
		threadList.snapshotReceived(facts, threadList.snapshotRequested());
	}
	return {
		app,
		calls,
		accounts,
		events,
		announcements,
		storage,
		savedMail,
		threadList,
		queue,
		actions,
		names: () => calls.map(([name]) => name),
		shown: () => [...new Set(rowIds(mailboxView(threadList.mailbox(), app.now, 20)))].toSorted(),
		last: () => announcements.at(-1),
		stored: () => [...storage.stores.get('queue').values()],
		/** Moves the clock on, firing the timers that fall due. */
		async elapse(ms) {
			app.now += ms;
			const due = app.timers.filter((timer) => timer.at <= app.now);
			app.timers = app.timers.filter((timer) => timer.at > app.now);
			due.forEach(({ callback }) => callback());
			await flush();
		},
		/** What clientmain does when the mailbox of a GET arrives. */
		receive(mail = facts) {
			const request = threadList.snapshotRequested();
			threadList.snapshotReceived(mail, request);
			queue.mailboxReceived(request.sentAt);
			return request;
		},
		seen: (threadId) => actions.seenInList(threadId),
	};
}
