/**
 * Downloads the messages of the listed threads ahead of time, so that a thread
 * opens at once, keeps the open one current, and saves them on the device for
 * later launches and for reading offline. What to fetch and what to keep is
 * decided in thread_data_state.
 */
import type {Mailbox, MailboxThread} from '../shared/mailbox.js';
import type {Result, ThreadDataResponse} from './api.js';
import {NOT_SAVED_OFFLINE, OfflineError} from './connection.js';
import type {SavedThreadInfo, SavedThreads} from './saved_mail.js';
import {
	currentData,
	dataKey,
	diskForgotten,
	diskIndexLoaded,
	downloaded,
	downloadFailed,
	fetched,
	forgotten,
	goneFromDisk,
	initialThreadDataState,
	isBackingOff,
	isSaved,
	messageIdsKey,
	nextDiskReads,
	nextDownloads,
	nextFurtherDownloads,
	maySave,
	nextRetryAt,
	nextSaveRetryAt,
	saveFailed,
	savedToDisk,
	saveStarted,
	saveSucceeded,
	unsavedHeld,
	used,
	type MessageIdsKey,
	type Priority,
} from './thread_data_state.js';
import {httpStatusOf} from './retry.js';

/** Characters of message bodies. */
export const THREAD_DATA_BUDGET = 20_000_000;
export const MAX_CONCURRENT_DOWNLOADS = 3;
export const MAX_CONCURRENT_FURTHER_DOWNLOADS = 2;
/** Characters of message bodies saved on the device; about 100 MB at worst. */
export const DISK_BUDGET = 50_000_000;
/** How long a download may go without receiving anything before it is given up on. */
export const NO_DATA_TIMEOUT_MS = 30_000;
/** How long a running download may go without receiving anything before opening its thread also sends a fresh request. */
export const STALLED_AFTER_MS = 3_000;

export interface ThreadDataStore {
	/** The held copy, only if it has exactly the messages the mailbox says the thread has. */
	held(threadId: string): ThreadDataResponse | null;
	/** The copy saved on the device, only if it has exactly the messages the mailbox says the thread has. */
	readSaved(threadId: string): Promise<ThreadDataResponse | null>;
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
	/** Drops everything in memory, including the results of requests still running. What is saved stays. */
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
	/** Whether it was started only to save a thread further down the list. */
	readonly further: boolean;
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

export function createThreadDataStore({
	fetchThreadData, mailbox, isActive, now, setTimer, budget = THREAD_DATA_BUDGET,
	saved, diskBudget = DISK_BUDGET, furtherThreadIds, isOffline, onStalled,
}: {
	/**
	 * cache is 'no-store' for a request sent while another for the thread is still
	 * running: Chrome otherwise holds it back until that one has ended.
	 * onProgress is to be called whenever some of the response arrives.
	 */
	fetchThreadData: (threadId: string, options: {readonly signal: AbortSignal; readonly cache: 'default' | 'no-store'; readonly onProgress: () => void}) => Promise<Result<ThreadDataResponse>>;
	mailbox: () => Mailbox | null;
	/** Whether downloading ahead is allowed: the page is visible, the account connected and Nailbox reachable. */
	isActive: () => boolean;
	now: () => number;
	/** Returns what cancels the timer. */
	setTimer: (callback: () => void, delayMs: number) => () => void;
	budget?: number;
	/** Where threads are saved on the device. */
	saved: SavedThreads;
	diskBudget?: number;
	/** The threads of the longer list that is saved for reading offline, including the shown ones. */
	furtherThreadIds: () => readonly string[];
	isOffline: () => boolean;
	/** Called when a download received nothing for NO_DATA_TIMEOUT_MS. */
	onStalled: () => void;
}): ThreadDataStore {
	// Only ever reassigned to the result of a thread_data_state transition.
	let state = initialThreadDataState();
	let shownIds: readonly string[] = [];
	let watched: Watch | null = null;
	/** A thread that was to be checked while downloading wasn't allowed. */
	let owedRefresh: string | null = null;
	let cancelTimer = function(): void {};
	const inFlight = new Map<string, Download>();
	const reading = new Map<string, Promise<ThreadDataResponse | null>>();
	/** Resolves once what is saved on the device is known. null until first needed. */
	let indexLoad: Promise<void> | null = null;
	let isIndexLoaded = false;
	/** Counts the discards, so that a read started before one is ignored. */
	let discards = 0;

	function loadIndex(): Promise<void> {
		const startedIn = discards;
		indexLoad ??= saved.index()
			.catch(function(error: unknown): ReadonlyMap<string, SavedThreadInfo> {
				console.error('Failed to read which threads are saved', error);
				return new Map();
			})
			.then(function(index) {
				if (startedIn === discards) {
					state = diskIndexLoaded(state, index);
					isIndexLoaded = true;
					pump();
				}
			})
			.catch(function(error: unknown) {
				console.error('Failed to start on the saved threads', error);
			});
		return indexLoad;
	}

	function removeSaved(threadIds: readonly string[]): void {
		state = diskForgotten(state, threadIds);
		saved.remove(threadIds);
	}

	function priorities(): (threadId: string) => Priority {
		const shown = new Set(shownIds);
		const further = new Set(furtherThreadIds());
		return function(threadId) {
			if (shown.has(threadId) || watched?.threadId === threadId) {
				return 'shown';
			}
			return further.has(threadId) ? 'further' : 'unlisted';
		};
	}

	function save(threadId: string, data: ThreadDataResponse, requestedFor: MessageIdsKey, opened: boolean): void {
		// Or threads would count as saved, and be read from a device that doesn't have them.
		if (!saved.hasStorage || !maySave(state, threadId, now())) {
			return;
		}
		const change = savedToDisk(state, {threadId, data, requestedFor, opened, priorityOf: priorities(), budget: diskBudget, now: now()});
		state = change.state;
		saved.remove(change.remove);
		if (change.save === null) {
			return;
		}
		const deviceAttempts = state.saving.device?.attempts ?? 0;
		const entry = state.disk.get(threadId);
		const startedIn = discards;
		state = saveStarted(state);
		saved.save(threadId, change.save, data)
			.then(function(isSavedNow) {
				if (startedIn !== discards) {
					return;
				}
				if (isSavedNow) {
					state = saveSucceeded(state, threadId);
					if (deviceAttempts > 0) {
						// For what waited for the device to work again.
						pump();
					}
					return;
				}
				// An older copy may still be there, so it goes too, unless saved anew meanwhile.
				if (state.disk.get(threadId) === entry) {
					removeSaved([threadId]);
				}
				state = saveFailed(state, threadId, {deviceAttempts, now: now()});
				console.warn('Failed to save a thread, so trying again later', {threadId, failure: state.saving.device});
				pump();
			})
			.catch(function(error: unknown) {
				console.error('Failed to take in the outcome of saving a thread', {threadId}, error);
			});
	}

	/** Reads a saved thread into memory; null if there turns out to be no usable copy. */
	function readFromDisk(threadId: string): Promise<ThreadDataResponse | null> {
		const running = reading.get(threadId);
		if (running !== undefined) {
			return running;
		}
		const entry = state.disk.get(threadId);
		if (entry?.kind !== 'saved') {
			return Promise.resolve(null);
		}
		const read = saved.read(threadId)
			.catch(function(error: unknown) {
				console.error('Failed to read a saved thread', {threadId}, error);
				return null;
			})
			.then(function(data): ThreadDataResponse | null {
				// Discarded or forgotten meanwhile.
				if (reading.get(threadId) !== read) {
					return null;
				}
				reading.delete(threadId);
				// Saved anew or removed meanwhile.
				if (state.disk.get(threadId) !== entry) {
					pump();
					return null;
				}
				if (data === null || dataKey(data) !== entry.key) {
					console.warn('A saved thread could not be read, so it is dropped', {threadId});
					removeSaved([threadId]);
				} else {
					state = downloaded(state, {
						threadId, data, requestedFor: entry.key, shown: new Set(shownIds), budget, now: now(), opened: false,
					});
				}
				pump();
				return data !== null && dataKey(data) === entry.key ? data : null;
			})
			.catch(function(error: unknown) {
				console.error('Failed to take in a saved thread', {threadId}, error);
				return null;
			});
		reading.set(threadId, read);
		return read;
	}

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
				onStalled();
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
	function track(threadId: string, pending: Pending, openedByUser: boolean, further: boolean = false): Download {
		const download: Download = {
			openedByUser,
			further,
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
					if (running.further && !opened && !shownIds.includes(threadId)) {
						state = fetched(state, threadId);
					} else {
						state = downloaded(state, {
							threadId, data: result.value, requestedFor, shown: new Set(shownIds), budget, now: now(), opened,
						});
						deliver(threadId, requestedFor, result.value);
					}
					save(threadId, result.value, requestedFor, opened);
				} else if (isOffline() && httpStatusOf(result.error) !== 404) {
					// Says nothing about the thread, so it is no reason to back off later.
					console.info('A thread download failed while offline', {threadId, requestedFor}, result.error);
				} else {
					const notFound = httpStatusOf(result.error) === 404;
					state = downloadFailed(state, {threadId, requestedFor, notFound, now: now()});
					if (notFound) {
						saved.remove([threadId]);
					}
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

	/**
	 * Starts whatever should be read from the device or downloading now, and
	 * arranges to be called again after a backoff.
	 */
	function pump(): void {
		cancelTimer();
		cancelTimer = function() {};
		if (!isIndexLoaded) {
			// Or what is saved would be downloaded again.
			void loadIndex();
			return;
		}
		const threads = threadsById();
		if (mailbox() !== null) {
			removeSaved(goneFromDisk(state, new Set(threads.keys())));
		}
		// E.g. a thread that left the mailbox and returned, or one the device failed to take.
		unsavedHeld(state, [...threads.values()]).forEach(function({threadId, data, requestedFor}) {
			save(threadId, data, requestedFor, watched?.threadId === threadId);
		});
		const shown = wanted(shownIds, threads);
		// Reading the device is fine even while nothing may be downloaded.
		nextDiskReads(state, {shown, budget}).forEach(function(threadId) { void readFromDisk(threadId); });
		if (!isActive()) {
			// Saving what is held needs no connection.
			scheduleRetry(nextSaveRetryAt(state, now()));
			return;
		}
		if (owedRefresh !== null) {
			const owed = owedRefresh;
			owedRefresh = null;
			if (watched?.threadId === owed) {
				fetchInBackground(owed);
			}
		}
		// The open thread is what the user is looking at, so it doesn't wait for a free slot.
		const open = watched === null ? [] : wanted([watched.threadId], threads).filter(({messageIds}) => {
			const key = messageIdsKey(messageIds);
			return key !== watched?.shown && key !== watched?.answeredFor;
		});
		open.filter(({threadId, messageIds}) => !isBackingOff(state, threadId, messageIdsKey(messageIds), now()))
			.forEach(({threadId}) => fetchInBackground(threadId));
		const furtherRunning = [...inFlight.values()].filter((download) => download.further).length;
		nextDownloads(state, {shown, inFlight: new Set(inFlight.keys()), limit: MAX_CONCURRENT_DOWNLOADS - (inFlight.size - furtherRunning), budget, now: now()})
			.forEach(fetchInBackground);
		const further = pumpFurther(threads);
		scheduleRetry(nextRetryAt(state, [...open, ...shown, ...further], now()), nextSaveRetryAt(state, now()));
	}

	/** Pumps again at the earliest of these times. */
	function scheduleRetry(...times: ReadonlyArray<number | null>): void {
		const due = times.flatMap((time): number[] => (time === null ? [] : [time]));
		if (due.length > 0) {
			// pump may have been entered again from within, leaving a timer.
			cancelTimer();
			cancelTimer = setTimer(pump, Math.min(...due) - now());
		}
	}

	/** Downloads for the device only, once no shown thread is waiting. Returns the threads concerned. */
	function pumpFurther(threads: ReadonlyMap<string, MailboxThread>): readonly MailboxThread[] {
		if (!saved.hasStorage) {
			return [];
		}
		if (shownIds.some((threadId) => inFlight.has(threadId) || reading.has(threadId))) {
			return [];
		}
		const shown = new Set(shownIds);
		const further = wanted(furtherThreadIds().filter((threadId) => !shown.has(threadId)), threads);
		const running = [...inFlight.values()].filter((download) => download.further).length;
		// While the device fails to save, one at a time, to find out whether it works again.
		const limit = state.saving.device === null ? MAX_CONCURRENT_FURTHER_DOWNLOADS : 1;
		nextFurtherDownloads(state, {
			further, inFlight: new Set(inFlight.keys()), limit: limit - running,
			budget: diskBudget, priorityOf: priorities(), now: now(),
		}).forEach(function(threadId) {
			track(threadId, send(threadId), false, true).result.catch(function(error: unknown) {
				console.error('Downloading a thread to save it threw', {threadId}, error);
			});
		});
		return further;
	}

	return {
		held: function(threadId) {
			const data = currentData(state, threadId, threadsById().get(threadId)?.messageIds ?? null);
			if (data !== null) {
				state = used(state, threadId, now());
			}
			return data;
		},
		readSaved: async function(threadId) {
			await loadIndex();
			const messageIds = threadsById().get(threadId)?.messageIds;
			if (messageIds === undefined || !isSaved(state, threadId, messageIdsKey(messageIds))) {
				return null;
			}
			return readFromDisk(threadId);
		},
		load: function(threadId) {
			if (isOffline()) {
				return Promise.resolve({ok: false, error: new OfflineError(NOT_SAVED_OFFLINE)});
			}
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
			} else {
				owedRefresh = threadId;
			}
		},
		watch: function(threadId, shownMessageIds, onData) {
			watched = {threadId, shown: messageIdsKey(shownMessageIds), answeredFor: null, onData};
			pump();
		},
		unwatch: function() {
			watched = null;
			owedRefresh = null;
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
			saved.remove([threadId]);
			reading.delete(threadId);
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
			reading.clear();
			discards += 1;
			indexLoad = null;
			isIndexLoaded = false;
			shownIds = [];
			watched = null;
			owedRefresh = null;
			state = initialThreadDataState();
		},
	};
}
