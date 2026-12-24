/**
 * Downloads the messages of the listed threads ahead of time, so that a thread
 * opens at once, and keeps the open one current. What to fetch and what to keep
 * is decided in thread_data_state.
 */
import type {Mailbox, MailboxThread} from '../shared/mailbox.js';
import type {Result, ThreadDataResponse} from './api.js';
import {
	currentData,
	dataKey,
	downloaded,
	downloadFailed,
	forgotten,
	initialThreadDataState,
	isBackingOff,
	messageIdsKey,
	nextDownloads,
	nextRetryAt,
	used,
	type MessageIdsKey,
} from './thread_data_state.js';
import {httpStatusOf} from './retry.js';

/** Characters of message bodies. */
export const THREAD_DATA_BUDGET = 20_000_000;
export const MAX_CONCURRENT_DOWNLOADS = 3;
/** How long a download may go without receiving anything before it is given up on. */
export const NO_DATA_TIMEOUT_MS = 30_000;
/** How long a running download may go without receiving anything before opening its thread also sends a fresh request. */
export const STALLED_AFTER_MS = 3_000;

export interface ThreadDataStore {
	/** The held copy, only if it has exactly the messages the mailbox says the thread has. */
	held(threadId: string): ThreadDataResponse | null;
	/**
	 * Fetches the thread for the user, now. Shares a request that is already
	 * running, unless nothing has arrived for so long that it may be stalled: then
	 * a fresh one is sent too, and whichever succeeds first is used.
	 */
	load(threadId: string): Promise<Result<ThreadDataResponse>>;
	/** Fetches in the background, for the watcher to hear of. A failure is only logged. */
	refresh(threadId: string): void;
	/**
	 * Watches the open thread, replacing any earlier watch: it is fetched again
	 * when the mailbox learns of messages that aren't among shownMessageIds, and
	 * onData is given every later download of it.
	 */
	watch(threadId: string, shownMessageIds: readonly string[], onData: (data: ThreadDataResponse) => void): void;
	unwatch(): void;
	/** Call with every rendering of the list, with its threads in display order. */
	listRendered(threadIds: readonly string[]): void;
	/** Call when downloading may be possible again, e.g. the page became visible. */
	resume(): void;
	/** Drops the thread's copy, e.g. when it changed without getting a new message. */
	forget(threadId: string): void;
	/** Drops everything, including the results of requests still running. */
	discard(): void;
}

interface Watch {
	readonly threadId: string;
	readonly shown: MessageIdsKey;
	/** What the mailbox held when the last download of it was asked for. */
	readonly answeredFor: MessageIdsKey | null;
	readonly onData: (data: ThreadDataResponse) => void;
}

interface Response {
	readonly result: Result<ThreadDataResponse>;
	/** What the mailbox held of the thread when the request was sent. */
	readonly requestedFor: MessageIdsKey;
}

/** What is being waited for: one request, or two racing. */
interface Pending {
	/** Never rejects. */
	readonly response: Promise<Response>;
	/** When data last arrived, or when the latest request was sent if none has since. */
	readonly lastDataAt: () => number;
	/**
	 * Aborts whatever is still running of it. With supersededBy, whoever waits for
	 * what was aborted gets that response instead.
	 */
	readonly cancel: (supersededBy?: Promise<Response>) => void;
}

interface Download extends Pending {
	/** Whether the user asked for the thread while it ran. */
	readonly openedByUser: boolean;
	/** Settles once the response has been recorded. */
	readonly result: Promise<Result<ThreadDataResponse>>;
}

/**
 * The first of the two to succeed; if neither does, the later one's failure.
 * The loser is aborted: while it runs, Chrome holds back any further request
 * for the same URL, such as the one that fetches a new reply.
 */
function firstSuccess(earlier: Pending, later: Pending): Pending {
	function succeeding(mine: Pending, other: Pending): Promise<Response> {
		return mine.response.then(function(response) {
			if (!response.result.ok) {
				throw response;
			}
			other.cancel(mine.response);
			return response;
		});
	}
	return {
		// Promise.any rejects only once both have failed.
		response: Promise.any([succeeding(earlier, later), succeeding(later, earlier)])
			.catch(function() { return later.response; }),
		lastDataAt: function() { return Math.max(earlier.lastDataAt(), later.lastDataAt()); },
		cancel: function(supersededBy) {
			earlier.cancel(supersededBy);
			later.cancel(supersededBy);
		},
	};
}

export function createThreadDataStore({fetchThreadData, mailbox, isActive, now, setTimer, budget = THREAD_DATA_BUDGET}: {
	/**
	 * cache is 'no-store' for a request sent while another for the thread is still
	 * running: Chrome otherwise holds it back until that one has ended.
	 * onProgress is to be called whenever some of the response arrives.
	 */
	fetchThreadData: (threadId: string, options: {readonly signal: AbortSignal; readonly cache: 'default' | 'no-store'; readonly onProgress: () => void}) => Promise<Result<ThreadDataResponse>>;
	mailbox: () => Mailbox | null;
	/** Whether downloading ahead is allowed: the page is visible and the account connected. */
	isActive: () => boolean;
	now: () => number;
	/** Returns what cancels the timer. */
	setTimer: (callback: () => void, delayMs: number) => () => void;
	budget?: number;
}): ThreadDataStore {
	// Only ever reassigned to the result of a thread_data_state transition.
	let state = initialThreadDataState();
	let shownIds: readonly string[] = [];
	let watched: Watch | null = null;
	let cancelTimer = function(): void {};
	const inFlight = new Map<string, Download>();

	function threadsById(): ReadonlyMap<string, MailboxThread> {
		return new Map((mailbox()?.threads ?? []).map((thread) => [thread.threadId, thread]));
	}

	/** Those of threadIds that the mailbox holds, in the same order. */
	function wanted(threadIds: readonly string[], threads: ReadonlyMap<string, MailboxThread>): readonly MailboxThread[] {
		return threadIds.flatMap((threadId): MailboxThread[] => {
			const thread = threads.get(threadId);
			return thread === undefined ? [] : [thread];
		});
	}

	/** One request, which fails if nothing arrives for NO_DATA_TIMEOUT_MS. */
	function send(threadId: string, cache: 'default' | 'no-store' = 'default'): Pending {
		const requestedFor = messageIdsKey(threadsById().get(threadId)?.messageIds ?? []);
		const abort = new AbortController();
		let lastDataAt = now();
		// null once the request has ended or been cancelled.
		let stopTimeout: (() => void) | null = null;
		function end(): void {
			stopTimeout?.();
			stopTimeout = null;
		}
		let supersede = function(_replacement: Promise<Response>): void {};
		const response = new Promise<Response>(function(resolve) {
			supersede = resolve;
			function giveUp(): void {
				const error = new Error('Gave up downloading the thread: no data arrived for ' + NO_DATA_TIMEOUT_MS / 1000 + ' s');
				console.warn('Aborting a thread download', { threadId, requestedFor }, error);
				end();
				// Resolved here too, so the download ends even if the request ignores the abort.
				resolve({result: {ok: false, error}, requestedFor});
				abort.abort(error);
			}
			function onProgress(): void {
				if (stopTimeout !== null) {
					lastDataAt = now();
					stopTimeout();
					stopTimeout = setTimer(giveUp, NO_DATA_TIMEOUT_MS);
				}
			}
			stopTimeout = setTimer(giveUp, NO_DATA_TIMEOUT_MS);
			new Promise<Result<ThreadDataResponse>>(function(done) { done(fetchThreadData(threadId, {signal: abort.signal, cache, onProgress})); })
				.catch(function(error: unknown): Result<ThreadDataResponse> {
					return {ok: false, error: error instanceof Error ? error : new Error(String(error))};
				})
				.then(function(result) {
					end();
					resolve({result, requestedFor});
				});
		});
		return {
			response,
			lastDataAt: function() { return lastDataAt; },
			cancel: function(supersededBy) {
				// Nothing is running any more, and whoever waited has been answered.
				if (stopTimeout === null) {
					return;
				}
				end();
				// Before aborting, so that the abort's error can't be the response.
				if (supersededBy !== undefined) {
					supersede(supersededBy);
				}
				abort.abort(new Error('The download is no longer needed'));
			},
		};
	}

	/** Makes `pending` the thread's running download, and records what it brings. */
	function track(threadId: string, pending: Pending, openedByUser: boolean): Download {
		const download: Download = {
			openedByUser,
			...pending,
			result: pending.response.then(function({result, requestedFor}) {
				// Forgotten, discarded or replaced while running, so the result mustn't be kept.
				// By response, as the entry is replaced when the user opens the thread.
				const running = inFlight.get(threadId);
				if (running?.response !== pending.response) {
					console.info('Not keeping a thread download that was discarded or replaced while running', {threadId});
					return result;
				}
				inFlight.delete(threadId);
				const opened = running.openedByUser || watched?.threadId === threadId;
				if (result.ok) {
					state = downloaded(state, {
						threadId, data: result.value, requestedFor, shown: new Set(shownIds), budget, now: now(), opened,
					});
					deliver(threadId, requestedFor, result.value);
				} else {
					state = downloadFailed(state, {threadId, requestedFor, notFound: httpStatusOf(result.error) === 404, now: now()});
					console.warn('Failed to download thread data', {threadId, requestedFor, failure: state.failures.get(threadId)}, result.error);
				}
				pump();
				return result;
			}),
		};
		inFlight.set(threadId, download);
		return download;
	}

	function deliver(threadId: string, requestedFor: MessageIdsKey, data: ThreadDataResponse): void {
		if (watched?.threadId !== threadId) {
			return;
		}
		watched = {...watched, shown: dataKey(data), answeredFor: requestedFor};
		try {
			watched.onData(data);
		} catch (error) {
			console.error('Failed to show newly downloaded thread data', {threadId}, error);
		}
	}

	function fetchInBackground(threadId: string): void {
		(inFlight.get(threadId) ?? track(threadId, send(threadId), false)).result.catch(function(error: unknown) {
			console.error('Background thread download threw', {threadId}, error);
		});
	}

	/** Starts whatever should be downloading now, and arranges to be called again after a backoff. */
	function pump(): void {
		cancelTimer();
		cancelTimer = function() {};
		if (!isActive()) {
			return;
		}
		const threads = threadsById();
		// The open thread is what the user is looking at, so it doesn't wait for a free slot.
		const open = watched === null ? [] : wanted([watched.threadId], threads).filter(({messageIds}) => {
			const key = messageIdsKey(messageIds);
			return key !== watched?.shown && key !== watched?.answeredFor;
		});
		open.filter(({threadId, messageIds}) => !isBackingOff(state, threadId, messageIdsKey(messageIds), now()))
			.forEach(({threadId}) => fetchInBackground(threadId));
		const shown = wanted(shownIds, threads);
		nextDownloads(state, {shown, inFlight: new Set(inFlight.keys()), limit: MAX_CONCURRENT_DOWNLOADS, budget, now: now()})
			.forEach(fetchInBackground);
		const retryAt = nextRetryAt(state, [...open, ...shown], now());
		if (retryAt !== null) {
			cancelTimer = setTimer(pump, retryAt - now());
		}
	}

	return {
		held: function(threadId) {
			const data = currentData(state, threadId, threadsById().get(threadId)?.messageIds ?? null);
			if (data !== null) {
				state = used(state, threadId, now());
			}
			return data;
		},
		load: function(threadId) {
			const running = inFlight.get(threadId);
			if (running === undefined) {
				return track(threadId, send(threadId), true).result;
			}
			const silentForMs = now() - running.lastDataAt();
			if (silentForMs <= STALLED_AFTER_MS) {
				inFlight.set(threadId, {...running, openedByUser: true});
				return running.result;
			}
			console.warn('A thread download may be stalled, so also sending a fresh request', {threadId, silentForMs});
			return track(threadId, firstSuccess(running, send(threadId, 'no-store')), true).result;
		},
		refresh: function(threadId) {
			if (isActive()) {
				fetchInBackground(threadId);
			}
		},
		watch: function(threadId, shownMessageIds, onData) {
			watched = {threadId, shown: messageIdsKey(shownMessageIds), answeredFor: null, onData};
			pump();
		},
		unwatch: function() {
			watched = null;
		},
		listRendered: function(threadIds) {
			shownIds = threadIds;
			// Later, so that downloading doesn't hold up the rendering.
			cancelTimer();
			cancelTimer = setTimer(pump, 0);
		},
		resume: pump,
		forget: function(threadId) {
			const running = inFlight.get(threadId);
			state = forgotten(state, threadId);
			if (running?.openedByUser) {
				// The user is still waiting, so they get a new download's response.
				const replacement = send(threadId, 'no-store');
				track(threadId, replacement, true);
				running.cancel(replacement.response);
			} else {
				// Or Chrome would hold back the new download until this one ended.
				running?.cancel();
				inFlight.delete(threadId);
			}
			pump();
		},
		discard: function() {
			cancelTimer();
			cancelTimer = function() {};
			inFlight.clear();
			shownIds = [];
			watched = null;
			state = initialThreadDataState();
		},
	};
}
