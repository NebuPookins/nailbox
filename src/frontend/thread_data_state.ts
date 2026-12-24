/**
 * Which thread downloads are held in memory and saved on the device, which to
 * fetch next, and which to give up to stay within budget. Pure, so it doesn't
 * care where the data is held.
 */
import {threadIdsOfGroups, type ThreadListView} from '../shared/mailbox.js';
import type {ThreadDataResponse} from './api.js';
import type {SavedThreadInfo} from './saved_mail.js';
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

/** What is saved of a thread on the device. */
export type DiskEntry =
	/** requestedFor is only known of what was saved since the page loaded; for the rest it is the key. */
	| SavedThreadInfo & {readonly kind: 'saved'; readonly requestedFor: MessageIdsKey}
	/** Downloaded, but there was no room to save it. */
	| {readonly kind: 'left-out'; readonly size: number; readonly requestedFor: MessageIdsKey};

/** How much a saved thread is wanted: a lower one never pushes out a higher one. */
export type Priority = 'unlisted' | 'further' | 'shown';

const PRIORITY_RANK: Readonly<Record<Priority, number>> = {unlisted: 0, further: 1, shown: 2};

export interface DownloadFailure {
	readonly requestedFor: MessageIdsKey;
	readonly attempts: number;
	/** null: the server doesn't have the thread, so only new messages make it worth asking again. */
	readonly retryAt: number | null;
}

/** Saving on the device failing, for one thread or for all. */
export interface SaveFailure {
	readonly attempts: number;
	readonly retryAt: number;
}

export interface SaveHealth {
	/** null while the device takes writes. trying: one write is testing whether it does again. */
	readonly device: (SaveFailure & {readonly trying: boolean}) | null;
	/** So that one thread the device won't take doesn't keep being the one tried. */
	readonly threads: ReadonlyMap<string, SaveFailure>;
}

export interface ThreadDataState {
	readonly entries: ReadonlyMap<string, ThreadEntry>;
	readonly failures: ReadonlyMap<string, DownloadFailure>;
	readonly disk: ReadonlyMap<string, DiskEntry>;
	readonly saving: SaveHealth;
}

export function initialThreadDataState(): ThreadDataState {
	return {entries: new Map(), failures: new Map(), disk: new Map(), saving: {device: null, threads: new Map()}};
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

function withEntry<V>(entries: ReadonlyMap<string, V>, threadId: string, entry: V): ReadonlyMap<string, V> {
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

/** Whether to put a copy of `key` in memory, for a thread that already has an entry there. */
function isWantedAgain(entry: ThreadEntry, key: MessageIdsKey, room: number): boolean {
	switch (entry.kind) {
		case 'held':
			// requestedFor, so a download the mailbox disagrees with isn't repeated forever.
			return dataKey(entry.data) !== key && entry.requestedFor !== key;
		case 'left-out':
			return entry.requestedFor !== key || entry.size <= room;
	}
}

/** How many of the threads come before the first that was left out for lack of room. */
function countBeforeNoRoom(
	threads: readonly WantedThread[], entries: ReadonlyMap<string, ThreadEntry | DiskEntry>, room: number, budget: number,
): number {
	// One bigger than the whole budget says nothing about the room for others.
	const first = threads.findIndex(({threadId}) => {
		const entry = entries.get(threadId);
		return entry?.kind === 'left-out' && entry.size <= budget && entry.size > room;
	});
	return first === -1 ? threads.length : first;
}

/** The first of the candidates that together free at least `excess`, or all of them. */
function firstToFree<T extends {readonly size: number}>(candidates: readonly T[], excess: number): readonly T[] {
	const {count} = candidates.reduce(
		(taken, {size}) => (taken.freed < excess ? {freed: taken.freed + size, count: taken.count + 1} : taken),
		{freed: 0, count: 0},
	);
	return candidates.slice(0, count);
}

/**
 * Which shown threads to start downloading, in display order, at most `limit` of
 * them. After one that was left out for lack of room,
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
	const newOnesFrom = countBeforeNoRoom(shown, state.entries, room, budget);
	return shown.filter(({threadId, messageIds}, index) => {
		const key = messageIdsKey(messageIds);
		// One that is saved as it is now is read from the device instead.
		if (inFlight.has(threadId) || isBackingOff(state, threadId, key, now) || isSaved(state, threadId, key)) {
			return false;
		}
		const entry = state.entries.get(threadId);
		return entry === undefined ? index < newOnesFrom : isWantedAgain(entry, key, room);
	}).slice(0, Math.max(0, limit)).map((thread) => thread.threadId);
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
		return {...state, failures, entries: withEntry<ThreadEntry>(others, threadId, {kind: 'left-out', size, requestedFor})};
	}
	const held = [...others].flatMap(([id, entry]) => (entry.kind === 'held' ? [{id, size: entry.size, entry}] : []));
	const excess = totalSize(held) + size - budget;
	const candidates = held
		.filter(({id}) => opened || !shown.has(id))
		.sort((a, b) => Number(shown.has(a.id)) - Number(shown.has(b.id)) || a.entry.usedAt - b.entry.usedAt);
	const remaining = firstToFree(candidates, excess).reduce(
		(entries, {id, entry}) => (shown.has(id)
			? withEntry<ThreadEntry>(entries, id, {kind: 'left-out', size: entry.size, requestedFor: entry.requestedFor})
			: without(entries, id)),
		others,
	);
	return {...state, failures, entries: withEntry<ThreadEntry>(remaining, threadId, {kind: 'held', data, size, requestedFor, usedAt: now})};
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
		...state,
		disk: notFound ? without(state.disk, threadId) : state.disk,
		entries: notFound ? without(state.entries, threadId) : state.entries,
		failures: new Map([...state.failures, [threadId, {requestedFor, attempts, retryAt}]]),
	};
}

export function forgotten(state: ThreadDataState, threadId: string): ThreadDataState {
	return {...state, entries: without(state.entries, threadId), failures: without(state.failures, threadId), disk: without(state.disk, threadId)};
}

/** A download that succeeded but isn't to be held in memory. */
export function fetched(state: ThreadDataState, threadId: string): ThreadDataState {
	return {...state, failures: without(state.failures, threadId)};
}

/** Whether the device has a copy with exactly these messages. */
export function isSaved(state: ThreadDataState, threadId: string, key: MessageIdsKey): boolean {
	const entry = state.disk.get(threadId);
	return entry?.kind === 'saved' && entry.key === key;
}

/** What was on the device at the start; what has been saved since is newer. */
export function diskIndexLoaded(state: ThreadDataState, index: ReadonlyMap<string, SavedThreadInfo>): ThreadDataState {
	const loaded = [...index].map(([threadId, info]): [string, DiskEntry] => [threadId, {kind: 'saved', ...info, requestedFor: info.key}]);
	return {...state, disk: new Map([...loaded, ...state.disk])};
}

export function diskForgotten(state: ThreadDataState, threadIds: readonly string[]): ThreadDataState {
	const dropped = new Set(threadIds);
	return {...state, disk: new Map([...state.disk].filter(([threadId]) => !dropped.has(threadId)))};
}

/** The saved threads that the mailbox no longer has. */
export function goneFromDisk(state: ThreadDataState, threadIds: ReadonlySet<string>): readonly string[] {
	return [...state.disk.keys()].filter((threadId) => !threadIds.has(threadId));
}

/** Which shown threads to read from the device into memory. */
export function nextDiskReads(state: ThreadDataState, {shown, budget}: {shown: readonly WantedThread[]; budget: number}): readonly string[] {
	const room = roomFor(state.entries, new Set(shown.map((thread) => thread.threadId)), budget);
	return shown.filter(({threadId, messageIds}) => {
		const key = messageIdsKey(messageIds);
		if (!isSaved(state, threadId, key)) {
			return false;
		}
		const entry = state.entries.get(threadId);
		return entry === undefined || isWantedAgain(entry, key, room);
	}).map((thread) => thread.threadId);
}

function savedEntries(disk: ReadonlyMap<string, DiskEntry>): ReadonlyArray<{readonly id: string; readonly size: number; readonly savedAt: number}> {
	return [...disk].flatMap(([id, entry]) => (entry.kind === 'saved' ? [{id, size: entry.size, savedAt: entry.savedAt}] : []));
}

function totalSize(entries: ReadonlyArray<{readonly size: number}>): number {
	return entries.reduce((total, {size}) => total + size, 0);
}

/**
 * Which of the threads further down the list to download, only to save them, in
 * display order. Once one didn't fit, none that was never saved is started.
 */
export function nextFurtherDownloads(state: ThreadDataState, {further, inFlight, limit, budget, priorityOf, now}: {
	further: readonly WantedThread[];
	/** Every running download. */
	inFlight: ReadonlySet<string>;
	limit: number;
	budget: number;
	priorityOf: (threadId: string) => Priority;
	now: number;
}): readonly string[] {
	const room = budget - totalSize(savedEntries(state.disk).filter(({id}) => priorityOf(id) !== 'unlisted'));
	const newOnesFrom = countBeforeNoRoom(further, state.disk, room, budget);
	return further.filter(({threadId, messageIds}, index) => {
		const key = messageIdsKey(messageIds);
		// Nor one that couldn't be saved if it were downloaded now.
		if (inFlight.has(threadId) || isBackingOff(state, threadId, key, now) || !maySave(state, threadId, now)) {
			return false;
		}
		const entry = state.disk.get(threadId);
		switch (entry?.kind) {
			case undefined:
				return index < newOnesFrom;
			case 'saved':
				return entry.key !== key && entry.requestedFor !== key;
			case 'left-out':
				return entry.requestedFor !== key || entry.size <= room;
		}
	}).slice(0, Math.max(0, limit)).map((thread) => thread.threadId);
}

/** What saving a download takes: what to write, if it fits, and what to delete to make it fit. */
export interface DiskChange {
	readonly state: ThreadDataState;
	readonly save: SavedThreadInfo | null;
	readonly remove: readonly string[];
}

/**
 * Saves a download if it fits. It may push out threads wanted less, the least
 * wanted and oldest first; one the user opened may push out any.
 */
export function savedToDisk(state: ThreadDataState, {threadId, data, requestedFor, priorityOf, opened, budget, now}: {
	threadId: string;
	data: ThreadDataResponse;
	requestedFor: MessageIdsKey;
	priorityOf: (threadId: string) => Priority;
	opened: boolean;
	budget: number;
	now: number;
}): DiskChange {
	const size = sizeOf(data);
	const others = without(state.disk, threadId);
	const rank = (id: string): number => PRIORITY_RANK[priorityOf(id)];
	const ownRank = opened ? PRIORITY_RANK.shown : rank(threadId);
	const saved = savedEntries(others);
	const candidates = saved
		.filter(({id}) => opened || rank(id) < ownRank)
		.sort((a, b) => rank(a.id) - rank(b.id) || a.savedAt - b.savedAt);
	if (size > budget - (totalSize(saved) - totalSize(candidates))) {
		return {
			state: {...state, disk: withEntry<DiskEntry>(others, threadId, {kind: 'left-out', size, requestedFor})},
			save: null,
			// What is saved of it is outdated.
			remove: state.disk.get(threadId)?.kind === 'saved' ? [threadId] : [],
		};
	}
	const remove = firstToFree(candidates, totalSize(saved) + size - budget).map(({id}) => id);
	const info: SavedThreadInfo = {key: dataKey(data), size, savedAt: now};
	const kept = diskForgotten({...state, disk: others}, remove);
	return {
		state: {...kept, disk: withEntry<DiskEntry>(kept.disk, threadId, {kind: 'saved', ...info, requestedFor})},
		save: info,
		remove,
	};
}

const FIRST_SAVE_RETRY_DELAY_MS = 30_000;
const MAX_SAVE_RETRY_DELAY_MS = 30 * 60_000;

export function maySave(state: ThreadDataState, threadId: string, now: number): boolean {
	const {device, threads} = state.saving;
	const thread = threads.get(threadId);
	return (device === null || (!device.trying && now >= device.retryAt)) && (thread === undefined || now >= thread.retryAt);
}

export function saveStarted(state: ThreadDataState): ThreadDataState {
	const {device} = state.saving;
	return device === null ? state : {...state, saving: {...state.saving, device: {...device, trying: true}}};
}

export function saveSucceeded(state: ThreadDataState, threadId: string): ThreadDataState {
	return {...state, saving: {device: null, threads: without(state.saving.threads, threadId)}};
}

function failureAfter(attempts: number, now: number): SaveFailure {
	return {attempts, retryAt: now + Math.min(backoffDelayMs(attempts, FIRST_SAVE_RETRY_DELAY_MS), MAX_SAVE_RETRY_DELAY_MS)};
}

/** deviceAttempts is how often the device had failed when the write was started, so that writes started together count once. */
export function saveFailed(state: ThreadDataState, threadId: string, {deviceAttempts, now}: {deviceAttempts: number; now: number}): ThreadDataState {
	const threadAttempts = state.saving.threads.get(threadId)?.attempts ?? 0;
	return {
		...state,
		saving: {
			device: {...failureAfter(deviceAttempts + 1, now), trying: false},
			threads: withEntry(state.saving.threads, threadId, failureAfter(threadAttempts + 1, now)),
		},
	};
}

/** When saving may next be tried again; null if nothing is waiting. */
export function nextSaveRetryAt(state: ThreadDataState, now: number): number | null {
	const {device, threads} = state.saving;
	const times = [...(device === null ? [] : [device]), ...threads.values()].map(({retryAt}) => retryAt).filter((time) => time > now);
	return times.length === 0 ? null : Math.min(...times);
}

/** Held copies, as the mailbox has the thread, that the device lacks. */
export function unsavedHeld(state: ThreadDataState, threads: readonly WantedThread[]): ReadonlyArray<{
	readonly threadId: string;
	readonly data: ThreadDataResponse;
	readonly requestedFor: MessageIdsKey;
}> {
	return threads.flatMap(({threadId, messageIds}) => {
		const held = state.entries.get(threadId);
		if (held?.kind !== 'held' || dataKey(held.data) !== messageIdsKey(messageIds)) {
			return [];
		}
		const onDisk = state.disk.get(threadId);
		const isDealtWith = onDisk !== undefined
			&& (onDisk.requestedFor === held.requestedFor || (onDisk.kind === 'saved' && onDisk.key === dataKey(held.data)));
		return isDealtWith ? [] : [{threadId, data: held.data, requestedFor: held.requestedFor}];
	});
}
