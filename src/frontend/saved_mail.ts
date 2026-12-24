/**
 * The mail saved on the device, so that it shows at once at launch and can be
 * read while offline. Saving is only ever an extra: a failure is logged, and
 * everything carries on as if nothing had been saved.
 */
import {z} from 'zod';

import type {Mailbox} from '../shared/mailbox.js';
import {
	labelsResponseSchema,
	mailboxSchema,
	senderRenderModesSchema,
	threadDataResponseSchema,
	trustedImageSendersSchema,
	type LabelsResponse,
	type SenderRenderModesResponse,
	type ThreadDataResponse,
	type TrustedImageSendersResponse,
} from './api.js';
import type {MailStorage, StoreName, Write} from './storage.js';

export const MAILBOX_WRITE_DELAY_MS = 1_000;

export interface SavedMailbox {
	readonly emailAddress: string;
	/** When the GET that brought the mailbox was sent. */
	readonly savedAt: number;
	/** As the server sent it, without any pending actions. */
	readonly mailbox: Mailbox;
}

export interface SavedSettings {
	readonly labels: LabelsResponse;
	readonly renderModes: SenderRenderModesResponse;
	readonly trustedImageSenders: TrustedImageSendersResponse;
}

/** What is known of a saved thread without reading its messages. */
export interface SavedThreadInfo {
	/** messageIdsKey of the saved messages. */
	readonly key: string;
	readonly size: number;
	readonly savedAt: number;
}

export interface SavedThreads {
	index(): Promise<ReadonlyMap<string, SavedThreadInfo>>;
	read(threadId: string): Promise<ThreadDataResponse | null>;
	/** false if the write failed; never rejects. */
	save(threadId: string, info: SavedThreadInfo, data: ThreadDataResponse): Promise<boolean>;
	remove(threadIds: readonly string[]): void;
	/** false if the device has nowhere to save. */
	readonly hasStorage: boolean;
}

export interface SavedMail {
	readMailbox(): Promise<SavedMailbox | null>;
	/** Written a moment later; of several, only the newest is. */
	saveMailbox(saved: SavedMailbox): void;
	/** Writes now what is waiting to be written, e.g. as the page goes away. */
	flush(): void;
	readSetting<K extends keyof SavedSettings>(name: K): Promise<SavedSettings[K] | null>;
	saveSetting<K extends keyof SavedSettings>(name: K, value: SavedSettings[K]): void;
	readonly threads: SavedThreads;
	/** Deletes everything, including what earlier calls have yet to write. false if it couldn't. */
	erase(): Promise<boolean>;
	/**
	 * Call once the server has said whose mail this is, before saving any of it:
	 * erases what another account saved. false if there is such mail and it
	 * couldn't be erased. If it can't be told whose the saved mail is, none of it
	 * is given out any more.
	 */
	claim(emailAddress: string): Promise<boolean>;
}

/** Remembers, beyond this page, that an erasure is still owed. */
export interface EraseMarker {
	isPending(): boolean;
	setPending(pending: boolean): void;
}

function memoryEraseMarker(): EraseMarker {
	let isPending = false;
	return {isPending: () => isPending, setPending: (pending) => { isPending = pending; }};
}

const MAILBOX_KEY = 'current';
/** In the settings store: whose mail is saved. */
const OWNER_KEY = 'account';

const ownerSchema = z.object({emailAddress: z.string()});

const savedMailboxSchema: z.ZodType<SavedMailbox> = z.object({
	emailAddress: z.string(),
	savedAt: z.number(),
	mailbox: mailboxSchema,
});

const savedThreadInfoSchema: z.ZodType<SavedThreadInfo> = z.object({
	key: z.string(),
	size: z.number(),
	savedAt: z.number(),
});

const settingSchemas: {readonly [K in keyof SavedSettings]: z.ZodType<SavedSettings[K]>} = {
	labels: labelsResponseSchema,
	renderModes: senderRenderModesSchema,
	trustedImageSenders: trustedImageSendersSchema,
};

function threadDeletes(threadIds: readonly string[]): Write[] {
	return threadIds.flatMap((key): Write[] => [
		{kind: 'delete', store: 'threadIndex', key},
		{kind: 'delete', store: 'threads', key},
	]);
}

export function createSavedMail({storage, setTimer, persist, eraseMarker = memoryEraseMarker()}: {
	/** null if the device has nowhere to save. */
	storage: MailStorage | null;
	/** Returns what cancels the timer. */
	setTimer: (callback: () => void, delayMs: number) => () => void;
	/** Asks the browser not to evict what is saved. */
	persist: () => Promise<boolean>;
	eraseMarker?: EraseMarker;
}): SavedMail {
	// Writes and erasures run one at a time, in the order asked for. Reads run
	// together, after the writes asked for before them. createKeyedSerializer
	// doesn't fit: reads would have to join its queue to know when to start.
	/** Resolves once every write and erasure asked for so far has ended. */
	let written: Promise<unknown> = Promise.resolve();
	/** Resolves once every read asked for so far has ended. A write waits for it, so as not to change what is being read. */
	let readsDone: Promise<unknown> = Promise.resolve();
	/** Counts the erasures; what was asked for before the latest one is dropped. */
	let generation = 0;
	let persistAsked = false;
	let waiting: {readonly saved: SavedMailbox; readonly cancel: () => void} | null = null;

	/**
	 * What runs the operation once `after` has resolved. `dropped` is the outcome
	 * of one that was overtaken by an erasure. The promise never rejects.
	 */
	function attempt<T>(after: Promise<unknown>, what: string, context: object, dropped: T, operation: (storage: MailStorage) => Promise<T>, failed: T = dropped): Promise<T> {
		const askedIn = generation;
		return after.then(async (): Promise<T> => {
			if (storage === null || askedIn !== generation) {
				return dropped;
			}
			try {
				const value = await operation(storage);
				return askedIn === generation ? value : dropped;
			} catch (error) {
				console.error(`Saved mail: failed to ${what}`, context, error);
				return askedIn === generation ? failed : dropped;
			}
		});
	}

	function inTurnToRead<T>(what: string, context: object, fallback: T, operation: (storage: MailStorage) => Promise<T>): Promise<T> {
		// What should have been erased isn't given out.
		const result = attempt(written, what, context, fallback, async (database) => (eraseMarker.isPending() ? fallback : operation(database)));
		// Keeps none of what was read.
		readsDone = Promise.all([readsDone, result]).then(() => {});
		return result;
	}

	function inTurnToWrite<T>(what: string, context: object, dropped: T, operation: (storage: MailStorage) => Promise<T>, failed: T = dropped): Promise<T> {
		const result = attempt(Promise.all([written, readsDone]), what, context, dropped, operation, failed);
		written = result;
		return result;
	}

	function askToPersist(): void {
		if (persistAsked) {
			return;
		}
		persistAsked = true;
		persist().then(
			(granted) => { console.info('Saved mail: asked the browser to keep it', {granted}); },
			(error: unknown) => { console.warn('Saved mail: failed to ask the browser to keep it', error); },
		);
	}

	/** false if the write failed. */
	function save(what: string, context: object, operation: (storage: MailStorage) => Promise<void>): Promise<boolean> {
		return inTurnToWrite(what, context, true, async (database) => {
			await operation(database);
			askToPersist();
			return true;
		}, false);
	}

	async function clearAll(database: MailStorage): Promise<void> {
		eraseMarker.setPending(true);
		await database.clear();
		eraseMarker.setPending(false);
	}

	async function ownerOf(database: MailStorage): Promise<string | null> {
		const records = [await database.get('settings', OWNER_KEY), await database.get('mailbox', MAILBOX_KEY)];
		const owner = records.map((record) => ownerSchema.safeParse(record)).find((parsed) => parsed.success);
		return owner?.data.emailAddress ?? null;
	}

	/** The record if it fits the schema; one from an older version is dropped. */
	async function readRecord<T>(database: MailStorage, store: StoreName, key: string, schema: z.ZodType<T>, drop: readonly Write[]): Promise<T | null> {
		const record = await database.get(store, key);
		if (record === undefined) {
			return null;
		}
		const parsed = schema.safeParse(record);
		if (!parsed.success) {
			console.warn('Saved mail: dropping a record that doesn\'t fit', {store, key}, parsed.error);
			await database.write(drop);
			return null;
		}
		return parsed.data;
	}

	function flush(): void {
		if (waiting === null) {
			return;
		}
		const {saved, cancel} = waiting;
		waiting = null;
		cancel();
		void save('save the mailbox', {savedAt: saved.savedAt}, (database) => database.update('mailbox', MAILBOX_KEY, (existing) => {
			// Another tab may have saved a newer one.
			const older = z.object({savedAt: z.number()}).safeParse(existing);
			return older.success && older.data.savedAt > saved.savedAt ? undefined : saved;
		}));
	}

	function erase(): Promise<boolean> {
		generation += 1;
		waiting?.cancel();
		waiting = null;
		if (storage !== null) {
			// At once, in case the page goes away before its turn comes.
			eraseMarker.setPending(true);
		}
		return inTurnToWrite('erase everything', {}, true, async (database) => {
			await clearAll(database);
			return true;
		}, false);
	}

	if (storage !== null && eraseMarker.isPending()) {
		console.warn('Saved mail: an earlier erasure did not finish, so trying again');
		void erase();
	}

	return {
		readMailbox: () => inTurnToRead('read the mailbox', {}, null, (database) => readRecord(
			database, 'mailbox', MAILBOX_KEY, savedMailboxSchema, [{kind: 'delete', store: 'mailbox', key: MAILBOX_KEY}],
		)),
		saveMailbox(saved) {
			if (waiting !== null && waiting.saved.savedAt > saved.savedAt) {
				return;
			}
			waiting = {saved, cancel: waiting?.cancel ?? setTimer(flush, MAILBOX_WRITE_DELAY_MS)};
		},
		flush,
		readSetting: <K extends keyof SavedSettings>(name: K) => inTurnToRead<SavedSettings[K] | null>('read a setting', {name}, null, (database) => readRecord(
			database, 'settings', name, settingSchemas[name], [{kind: 'delete', store: 'settings', key: name}],
		)),
		saveSetting(name, value) {
			void save('save a setting', {name}, (database) => database.write([{kind: 'put', store: 'settings', key: name, value}]));
		},
		threads: {
			index: () => inTurnToRead<ReadonlyMap<string, SavedThreadInfo>>('read the thread index', {}, new Map(), async (database) => {
				const records = (await database.entries('threadIndex')).map(([threadId, record]) => ({threadId, parsed: savedThreadInfoSchema.safeParse(record)}));
				const invalid = records.flatMap(({threadId, parsed}) => (parsed.success ? [] : [threadId]));
				if (invalid.length > 0) {
					console.warn('Saved mail: dropping threads whose index records don\'t fit', {threadIds: invalid});
					await database.write(threadDeletes(invalid));
				}
				return new Map(records.flatMap(({threadId, parsed}) => (parsed.success ? [[threadId, parsed.data] as const] : [])));
			}),
			read: (threadId) => inTurnToRead('read a thread', {threadId}, null, (database) => readRecord(
				database, 'threads', threadId, threadDataResponseSchema, threadDeletes([threadId]),
			)),
			save(threadId, info, data) {
				return save('save a thread', {threadId, size: info.size}, (database) => database.write([
					{kind: 'put', store: 'threadIndex', key: threadId, value: info},
					{kind: 'put', store: 'threads', key: threadId, value: data},
				]));
			},
			remove(threadIds) {
				if (threadIds.length > 0) {
					void inTurnToWrite('remove threads', {threadIds}, undefined, (database) => database.write(threadDeletes(threadIds)));
				}
			},
			hasStorage: storage !== null,
		},
		erase,
		claim(emailAddress) {
			if (waiting !== null && waiting.saved.emailAddress !== emailAddress) {
				waiting.cancel();
				waiting = null;
			}
			return inTurnToWrite('make sure the saved mail is this account\'s', {}, true, async (database) => {
				let owner: string | null;
				try {
					owner = await ownerOf(database);
				} catch (error) {
					// The next launch erases it.
					console.error('Saved mail: failed to read whose it is, so it is no longer used', error);
					eraseMarker.setPending(true);
					return true;
				}
				if (eraseMarker.isPending() || (owner !== null && owner !== emailAddress)) {
					console.info('Saved mail: erasing what another account saved, or what should already be gone');
					await clearAll(database);
				}
				try {
					await database.write([{kind: 'put', store: 'settings', key: OWNER_KEY, value: {emailAddress}}]);
				} catch (error) {
					console.error('Saved mail: failed to record whose mail is saved', error);
				}
				return true;
			}, false);
		},
	};
}
