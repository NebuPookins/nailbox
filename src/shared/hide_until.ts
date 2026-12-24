/**
 * When a thread the user hid ("Later") shows again, and how threads rank by
 * it. Everything here is pure; the persisted records live in
 * data/hideUntils.json (see models/hide_until.ts).
 */
import type {Visibility} from './types/thread.js';

const MESSAGE_IS_STALE_AFTER = 7 * 24 * 60 * 60 * 1000; //1 week in milliseconds

/*
 * 1459135641259 (AKA 2016, March 27) is when the hiddenOn property was added. If
 * the property did not exist, just assume it was hidden "around now".
 */
const DEFAULT_HIDDEN_ON = 1459135641259;

const SHUFFLE_PERIOD = 60 * 60 * 1000; //1 hour in milliseconds

/** When a thread's messages arrived, in milliseconds since the epoch. */
export interface ThreadTimes {
	/** The newest message. */
	lastUpdated: number;
	/** The newest message that canBeUnseen, or null if there is none. */
	lastReceived: number | null;
}

/** What a hide-until is looked up by. */
export interface ThreadKey extends ThreadTimes {
	threadId: string;
}

/** What the comparator ranks a thread by. */
export interface ThreadSortInfo extends ThreadKey {
	/** Starred threads sort before unstarred ones in the same section. */
	starred: boolean;
}

/**
 * A persisted hide-until, e.g.
 *    {"type":"timestamp","value":"1455501600000", "hiddenOn":1459104449187}
 *    OR
 *    {"type":"when-i-have-time","hiddenOn":1459104449187}
 *
 * seenThrough is when the newest message the user had seen arrived; records
 * without it predate it, or were made by a client that didn't say.
 */
export type HideUntilRecord =
	| {type: 'timestamp'; value: string | number; hiddenOn?: number; seenThrough?: number}
	| {type: 'when-i-have-time'; hiddenOn: number; seenThrough?: number};

export type HideUntil =
	/** The thread was never hidden. */
	| {readonly type: 'none'}
	| {readonly type: 'timestamp'; readonly value: string | number; readonly hiddenOn: number; readonly seenThrough?: number}
	| {readonly type: 'when-i-have-time'; readonly hiddenOn: number; readonly seenThrough?: number};

const NEVER_HIDDEN: HideUntil = {type: 'none'};

function invalidRecord(problem: string, record: unknown): Error {
	return new Error(`Invalid hide-until record, ${problem}: ${JSON.stringify(record)}`);
}

/**
 * The hide-until a persisted record stands for; no record means never hidden.
 * Records come from a file, so this throws on one that doesn't fit the type.
 */
export function hideUntilFromRecord(record: HideUntilRecord | undefined): HideUntil {
	if (!record) {
		return NEVER_HIDDEN;
	}
	if (record.seenThrough !== undefined && typeof record.seenThrough !== 'number') {
		throw invalidRecord('seenThrough must be a number', record);
	}
	const seenThrough = record.seenThrough === undefined ? {} : {seenThrough: record.seenThrough};
	switch (record.type) {
		case 'timestamp':
			if (typeof record.value !== 'string' && typeof record.value !== 'number') {
				throw invalidRecord('value must be a string or a number', record);
			}
			if (record.hiddenOn && typeof record.hiddenOn !== 'number') {
				throw invalidRecord('hiddenOn must be a number', record);
			}
			return {type: 'timestamp', value: record.value, hiddenOn: record.hiddenOn ?? DEFAULT_HIDDEN_ON, ...seenThrough};
		case 'when-i-have-time':
			if (typeof record.hiddenOn !== 'number') {
				throw invalidRecord('hiddenOn must be a number', record);
			}
			return {type: 'when-i-have-time', hiddenOn: record.hiddenOn, ...seenThrough};
		default:
			record satisfies never;
			throw invalidRecord('unknown type', record);
	}
}

/**
 * Whether the thread has news since it was hidden (or was never hidden), which
 * puts it back among new threads: any message after the hide, or one from
 * someone else that the user hadn't seen when hiding it, however early it
 * arrived. My own reply that only shows up after the hide is neither.
 */
export function isUpdatedSince(hideUntil: HideUntil, {lastUpdated, lastReceived}: ThreadTimes): boolean {
	switch (hideUntil.type) {
		case 'none':
			return true;
		case 'timestamp':
		case 'when-i-have-time':
			return lastUpdated > hideUntil.hiddenOn
				|| (hideUntil.seenThrough !== undefined && lastReceived !== null && lastReceived > hideUntil.seenThrough);
	}
}

export function isWhenIHaveTime(hideUntil: HideUntil): boolean {
	return hideUntil.type === 'when-i-have-time';
}

/**
 * Times are in milliseconds since the epoch.
 *
 * 'updated' if the thread was updated since it was last hidden (or was never
 * hidden), or 'stale' if that update is over a week old.
 * 'visible' if it was hidden, but it is time for it to be visible again.
 * 'when-i-have-time' if it should be shown, but at a low priority.
 * 'hidden' if it should not be shown.
 */
export function visibilityOf(hideUntil: HideUntil, thread: ThreadTimes, now: number): Visibility {
	if (hideUntil.type === 'none' || isUpdatedSince(hideUntil, thread)) {
		return now - thread.lastUpdated > MESSAGE_IS_STALE_AFTER ? 'stale' : 'updated';
	}
	switch (hideUntil.type) {
		case 'timestamp':
			return now > Number.parseInt(String(hideUntil.value)) ? 'visible' : 'hidden';
		case 'when-i-have-time':
			return 'when-i-have-time';
	}
}

/** Negative if only a is starred, positive if only b is, else 0. */
function starredFirst(a: ThreadSortInfo, b: ThreadSortInfo): number {
	return Number(b.starred) - Number(a.starred);
}

/** The last tie-breaker, so the order never depends on the order of the input. */
function compareThreadIds(threadIdA: string, threadIdB: string): number {
	return Number(threadIdA > threadIdB) - Number(threadIdA < threadIdB);
}

/** A well-mixed 32-bit hash: FNV-1a, then MurmurHash3's finalizer so similar inputs land far apart. */
function hashOf(text: string): number {
	// A loop, as this runs for every thread on every sort.
	let fnv = 0x811c9dc5;
	for (let index = 0; index < text.length; index += 1) {
		fnv = Math.imul(fnv ^ text.charCodeAt(index), 0x01000193);
	}
	const first = Math.imul(fnv ^ (fnv >>> 16), 0x85ebca6b);
	const second = Math.imul(first ^ (first >>> 13), 0xc2b2ae35);
	return (second ^ (second >>> 16)) >>> 0;
}

/** Which shuffle of the "when I have time" threads is in force: the hour since the epoch. */
export function shuffleHourOf(now: number): number {
	return Math.floor(now / SHUFFLE_PERIOD);
}

/**
 * Orders "when I have time" threads in a shuffle that changes every hour.
 *
 * The user glances through that section for anything that catches their eye,
 * so each hour must bring a fresh selection from ALL candidates, rather than a
 * fixed 10 they never want to handle, while staying put within the hour. The
 * order depends only on (threadId, hour since the epoch), so re-sorting, on
 * the server or in the browser, never makes rows jump.
 */
function shuffledComparator(now: number): (threadIdA: string, threadIdB: string) => number {
	const hour = shuffleHourOf(now);
	// The hour is fixed here, so each thread is hashed once however often it is compared.
	const hashes = new Map<string, number>();
	const shuffleHashOf = (threadId: string): number => {
		const known = hashes.get(threadId);
		if (known !== undefined) {
			return known;
		}
		const hash = hashOf(`${hour}:${threadId}`);
		hashes.set(threadId, hash);
		return hash;
	};
	return (threadIdA, threadIdB) => (
		Math.sign(shuffleHashOf(threadIdA) - shuffleHashOf(threadIdB)) || compareThreadIds(threadIdA, threadIdB)
	);
}

const SECTION_ORDER: Record<HideUntil['type'], number> = {
	'none': 0,
	'timestamp': 1,
	'when-i-have-time': 2,
};

/**
 * Returns a comparator that sorts threads so that "newer" ones show up near the
 * top, in 3 sections:
 *
 * All threads which have an update since the last time they were hidden (or
 * which were never hidden at all) show up first, sorted by the order of those
 * updates.
 *
 * Then threads which were hidden and not updated since, ordered by the date on
 * which the hiding was performed. Filtering out those that should still be
 * hidden is up to the caller.
 *
 * Finally, threads that were hidden "until I have time" (and not updated
 * since), in an order that is reshuffled every hour (see shuffledComparator).
 *
 * Within each section, starred threads come before unstarred ones, and the
 * section's own order applies among each.
 */
export function hideUntilComparator(
	hideUntilFor: (thread: ThreadKey) => HideUntil,
	shuffledAt: number,
): (a: ThreadSortInfo, b: ThreadSortInfo) => number {
	// A thread updated since it was hidden, whichever way, is back among new
	// threads, so it sorts as if never hidden.
	const sortingHideUntilFor = (thread: ThreadSortInfo): HideUntil => {
		const hideUntil = hideUntilFor(thread);
		return isUpdatedSince(hideUntil, thread) ? NEVER_HIDDEN : hideUntil;
	};
	const compareShuffled = shuffledComparator(shuffledAt);

	return (a, b) => {
		const hideA = sortingHideUntilFor(a);
		const hideB = sortingHideUntilFor(b);
		const bySection = SECTION_ORDER[hideA.type] - SECTION_ORDER[hideB.type];
		if (bySection !== 0) {
			return Math.sign(bySection);
		}
		switch (hideA.type) {
			case 'none':
				return starredFirst(a, b) || Math.sign(b.lastUpdated - a.lastUpdated) || compareThreadIds(a.threadId, b.threadId);
			case 'timestamp':
				// Show the one that's been hidden the longest first.
				return starredFirst(a, b)
					|| (hideB.type === 'timestamp' ? Math.sign(hideA.hiddenOn - hideB.hiddenOn) : 0)
					|| compareThreadIds(a.threadId, b.threadId);
			case 'when-i-have-time':
				return starredFirst(a, b) || compareShuffled(a.threadId, b.threadId);
		}
	};
}
