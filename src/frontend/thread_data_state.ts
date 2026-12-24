/**
 * Which thread downloads are held, which to fetch next, and which to give up to
 * stay within budget. Pure, so it doesn't care where the data is held.
 */
import {threadIdsOfGroups, type ThreadListView} from '../shared/mailbox.js';
import type {ThreadDataResponse} from './api.js';
import {backoffDelayMs} from './retry.js';

const FIRST_RETRY_DELAY_MS = 5_000;
const MAX_RETRY_DELAY_MS = 5 * 60_000;

/** The message ids of a thread, in a form that can be compared. */
export type MessageIdsKey = string;

export function messageIdsKey(messageIds: readonly string[]): MessageIdsKey {
	return [...messageIds].sort().join(',');
}

export function dataKey(data: ThreadDataResponse): MessageIdsKey {
	return messageIdsKey(data.messages.map((message) => message.messageId));
}

/** A thread the mailbox holds. */
export interface WantedThread {
	readonly threadId: string;
	readonly messageIds: readonly string[];
}

/** requestedFor is what the mailbox held of the thread when the download was sent. */
export type ThreadEntry =
	| {readonly kind: 'held'; readonly data: ThreadDataResponse; readonly size: number; readonly requestedFor: MessageIdsKey; readonly usedAt: number}
	/** Downloaded, but there was no room for it. */
	| {readonly kind: 'left-out'; readonly size: number; readonly requestedFor: MessageIdsKey};

export interface DownloadFailure {
	readonly requestedFor: MessageIdsKey;
	readonly attempts: number;
	/** null: the server doesn't have the thread, so only new messages make it worth asking again. */
	readonly retryAt: number | null;
}

export interface ThreadDataState {
	readonly entries: ReadonlyMap<string, ThreadEntry>;
	readonly failures: ReadonlyMap<string, DownloadFailure>;
}

export function initialThreadDataState(): ThreadDataState {
	return {entries: new Map(), failures: new Map()};
}

/** The listed threads, in display order. */
export function shownThreadIds(view: ThreadListView): readonly string[] {
	return [...new Set(threadIdsOfGroups(view.groups))];
}

/** Characters of message bodies. */
export function sizeOf(data: ThreadDataResponse): number {
	return data.messages.reduce((total, message) => total + message.body.html.length + message.body.plainText.length, 0);
}

/** The held copy, if it has exactly the messages the mailbox says the thread has. */
export function currentData(state: ThreadDataState, threadId: string, messageIds: readonly string[] | null): ThreadDataResponse | null {
	const entry = state.entries.get(threadId);
	return messageIds !== null && entry?.kind === 'held' && dataKey(entry.data) === messageIdsKey(messageIds) ? entry.data : null;
}

function withEntry(entries: ReadonlyMap<string, ThreadEntry>, threadId: string, entry: ThreadEntry): ReadonlyMap<string, ThreadEntry> {
	return new Map([...entries, [threadId, entry]]);
}

function without<V>(map: ReadonlyMap<string, V>, threadId: string): ReadonlyMap<string, V> {
	return new Map([...map].filter(([id]) => id !== threadId));
}

export function used(state: ThreadDataState, threadId: string, now: number): ThreadDataState {
	const entry = state.entries.get(threadId);
	return entry?.kind === 'held' ? {...state, entries: withEntry(state.entries, threadId, {...entry, usedAt: now})} : state;
}

/** Whether a failure says not to ask for these messages yet. */
export function isBackingOff(state: ThreadDataState, threadId: string, key: MessageIdsKey, now: number): boolean {
	const failure = state.failures.get(threadId);
	return failure !== undefined && failure.requestedFor === key && (failure.retryAt === null || now < failure.retryAt);
}

/** The room the budget leaves beside the held threads that are in `kept`. */
function roomFor(entries: ReadonlyMap<string, ThreadEntry>, kept: ReadonlySet<string>, budget: number): number {
	return [...entries].reduce(
		(room, [threadId, entry]) => (entry.kind === 'held' && kept.has(threadId) ? room - entry.size : room),
		budget,
	);
}

/**
 * Which shown threads to start downloading, in display order, so that at most
 * `limit` downloads are running. After one that was left out for lack of room,
 * none that was never downloaded is started, as it would likely be thrown away.
 */
export function nextDownloads(state: ThreadDataState, {shown, inFlight, limit, budget, now}: {
	shown: readonly WantedThread[];
	inFlight: ReadonlySet<string>;
	limit: number;
	budget: number;
	now: number;
}): readonly string[] {
	const room = roomFor(state.entries, new Set(shown.map((thread) => thread.threadId)), budget);
	// One bigger than the whole budget says nothing about the room for others.
	const firstWithoutRoom = shown.findIndex(({threadId}) => {
		const entry = state.entries.get(threadId);
		return entry?.kind === 'left-out' && entry.size <= budget && entry.size > room;
	});
	return shown.filter(({threadId, messageIds}, index) => {
		const key = messageIdsKey(messageIds);
		if (inFlight.has(threadId) || isBackingOff(state, threadId, key, now)) {
			return false;
		}
		const entry = state.entries.get(threadId);
		switch (entry?.kind) {
			case undefined:
				return firstWithoutRoom === -1 || index < firstWithoutRoom;
			case 'held':
				// requestedFor, so a download the mailbox disagrees with isn't repeated forever.
				return dataKey(entry.data) !== key && entry.requestedFor !== key;
			case 'left-out':
				return entry.requestedFor !== key || entry.size <= room;
		}
	}).slice(0, Math.max(0, limit - inFlight.size)).map((thread) => thread.threadId);
}

/** When the first of these threads' backoffs ends; null if none is waiting. */
export function nextRetryAt(state: ThreadDataState, threads: readonly WantedThread[], now: number): number | null {
	const times = threads.flatMap(({threadId, messageIds}): number[] => {
		const failure = state.failures.get(threadId);
		return failure !== undefined && failure.requestedFor === messageIdsKey(messageIds) && failure.retryAt !== null && failure.retryAt > now
			? [failure.retryAt]
			: [];
	});
	return times.length === 0 ? null : Math.min(...times);
}

/**
 * Holds a download if it fits. Threads that aren't shown make way first, the
 * least recently used before the others. Shown ones only make way for a thread
 * the user opened, so that downloading ahead can't evict and refetch forever.
 */
export function downloaded(state: ThreadDataState, {threadId, data, requestedFor, shown, budget, now, opened}: {
	threadId: string;
	data: ThreadDataResponse;
	requestedFor: MessageIdsKey;
	shown: ReadonlySet<string>;
	budget: number;
	now: number;
	opened: boolean;
}): ThreadDataState {
	const failures = without(state.failures, threadId);
	const others = without(state.entries, threadId);
	const size = sizeOf(data);
	// The same rule as in nextDownloads; an opened thread may also take the shown ones' room.
	if (size > roomFor(others, opened ? new Set() : shown, budget)) {
		return {failures, entries: withEntry(others, threadId, {kind: 'left-out', size, requestedFor})};
	}
	const held = [...others].flatMap(([id, entry]) => (entry.kind === 'held' ? [{id, entry}] : []));
	const excess = held.reduce((total, {entry}) => total + entry.size, size) - budget;
	const candidates = held
		.filter(({id}) => opened || !shown.has(id))
		.sort((a, b) => Number(shown.has(a.id)) - Number(shown.has(b.id)) || a.entry.usedAt - b.entry.usedAt);
	// Each goes for as long as those before it haven't freed enough.
	const evicted = candidates.filter((_, index) => (
		candidates.slice(0, index).reduce((freed, {entry}) => freed + entry.size, 0) < excess
	));
	const remaining = evicted.reduce(
		(entries, {id, entry}) => (shown.has(id)
			? withEntry(entries, id, {kind: 'left-out', size: entry.size, requestedFor: entry.requestedFor})
			: without(entries, id)),
		others,
	);
	return {failures, entries: withEntry(remaining, threadId, {kind: 'held', data, size, requestedFor, usedAt: now})};
}

export function downloadFailed(state: ThreadDataState, {threadId, requestedFor, notFound, now}: {
	threadId: string;
	requestedFor: MessageIdsKey;
	notFound: boolean;
	now: number;
}): ThreadDataState {
	const previous = state.failures.get(threadId);
	const attempts = previous?.requestedFor === requestedFor ? previous.attempts + 1 : 1;
	const retryAt = notFound ? null : now + Math.min(backoffDelayMs(attempts, FIRST_RETRY_DELAY_MS), MAX_RETRY_DELAY_MS);
	return {
		entries: notFound ? without(state.entries, threadId) : state.entries,
		failures: new Map([...state.failures, [threadId, {requestedFor, attempts, retryAt}]]),
	};
}

export function forgotten(state: ThreadDataState, threadId: string): ThreadDataState {
	return {entries: without(state.entries, threadId), failures: without(state.failures, threadId)};
}
