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
import {MAIL_STORES, STORE_NAMES, type MailStorage, type StoreName, type Write} from './storage.js';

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

/** The saved actions that are still to be sent; records are checked by their user. */
export interface SavedQueue {
	/** By id; null if they couldn't be read. */
	read(): Promise<ReadonlyArray<readonly [string, unknown]> | null>;
	/** false if the write failed; never rejects. As do update and remove. */
	put(id: string, record: unknown): Promise<boolean>;
	/** In one transaction, so that another tab can't write in between; undefined leaves the record as it is. */
	update(id: string, change: (existing: unknown) => unknown): Promise<boolean>;
	remove(ids: readonly string[]): Promise<boolean>;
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
	readonly queue: SavedQueue;
	/** Told savedAt of each mailbox once it is on the device. */
	onMailboxSaved(listener: (savedAt: number) => void): void;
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

/** 'mail' spares the waiting actions, which each say whose they are. */
export type EraseScope = 'everything' | 'mail';

/** Remembers, beyond this page, that an erasure is still owed. */
export interface EraseMarker {
	pending(): EraseScope | null;
	setPending(scope: EraseScope | null): void;
}

function memoryEraseMarker(): EraseMarker {
	let pending: EraseScope | null = null;
	return {pending: () => pending, setPending: (scope) => { pending = scope; }};
}

/** An EraseMarker in localStorage, any access to which may throw. */
export function createStoredEraseMarker(local: () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, key: string): EraseMarker {
	return {
		pending() {
			try {
				const value = local().getItem(key);
				// Earlier versions wrote 'yes' and meant everything.
				return value === null ? null : value === 'mail' ? 'mail' : 'everything';
			} catch (error) {
				console.error('Failed to read whether saved mail is still to be erased', {key}, error);
				return null;
			}
		},
		setPending(scope) {
			try {
				if (scope === null) {
					local().removeItem(key);
				} else {
					local().setItem(key, scope);
				}
			} catch (error) {
				console.error('Failed to record whether saved mail is still to be erased', {key, scope}, error);
			}
		},
	};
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
	let savedListeners: ReadonlyArray<(savedAt: number) => void> = [];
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

	function inTurnToRead<T>(
		what: string,
		context: object,
		fallback: T,
		operation: (storage: MailStorage) => Promise<T>,
		isToBeErased: () => boolean = () => eraseMarker.pending() !== null,
	): Promise<T> {
		// What should have been erased isn't given out.
		const result = attempt(written, what, context, fallback, async (database) => (isToBeErased() ? fallback : operation(database)));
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

	async function clear(database: MailStorage, scope: EraseScope): Promise<void> {
		const widest = eraseMarker.pending() === 'everything' ? 'everything' : scope;
		eraseMarker.setPending(widest);
		await database.clear(widest === 'everything' ? STORE_NAMES : MAIL_STORES);
		eraseMarker.setPending(null);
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
		const askedIn = generation;
		void save('save the mailbox', {savedAt: saved.savedAt}, (database) => database.update('mailbox', MAILBOX_KEY, (existing) => {
			// Another tab may have saved a newer one.
			const older = z.object({savedAt: z.number()}).safeParse(existing);
			return older.success && older.data.savedAt > saved.savedAt ? undefined : saved;
		})).then((isSaved) => {
			if (isSaved && storage !== null && askedIn === generation) {
				savedListeners.forEach((listener) => listener(saved.savedAt));
			}
		}).catch((error: unknown) => {
			console.error('Saved mail: a listener for the saved mailbox failed', {savedAt: saved.savedAt}, error);
		});
	}

	/** false if there is nowhere to save, the write failed or an erasure overtook it. */
	function writeQueue(what: string, context: object, operation: (storage: MailStorage) => Promise<void>): Promise<boolean> {
		if (storage === null) {
			return Promise.resolve(false);
		}
		return inTurnToWrite(what, context, false, async (database) => {
			await operation(database);
			askToPersist();
			return true;
		});
	}

	/** As writeQueue, but false too while what would be written is still to be erased. */
	async function saveQueue(what: string, context: object, operation: (storage: MailStorage) => Promise<void>): Promise<boolean> {
		let isRefused = false;
		const isWritten = await writeQueue(what, context, async (database) => {
			if (eraseMarker.pending() === 'everything') {
				console.warn(`Saved mail: not trying to ${what}, as everything is still to be erased`, context);
				isRefused = true;
				return;
			}
			await operation(database);
		});
		return isWritten && !isRefused;
	}

	function erase(): Promise<boolean> {
		generation += 1;
		waiting?.cancel();
		waiting = null;
		if (storage !== null) {
			// At once, in case the page goes away before its turn comes.
			eraseMarker.setPending('everything');
		}
		return inTurnToWrite('erase everything', {}, true, async (database) => {
			await clear(database, 'everything');
			return true;
		}, false);
	}

	const owed = storage === null ? null : eraseMarker.pending();
	if (owed !== null) {
		console.warn('Saved mail: an earlier erasure did not finish, so trying again', {scope: owed});
		void (owed === 'everything' ? erase() : inTurnToWrite('erase the saved mail', {}, undefined, (database) => clear(database, 'mail')));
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
		queue: {
			read: () => inTurnToRead<ReadonlyArray<readonly [string, unknown]> | null>(
				'read the waiting actions', {}, null, (database) => database.entries('queue'), () => eraseMarker.pending() === 'everything',
			),
			put: (id, record) => saveQueue('save a waiting action', {id}, (database) => database.write([{kind: 'put', store: 'queue', key: id, value: record}])),
			update: (id, change) => saveQueue('update a waiting action', {id}, (database) => database.update('queue', id, change)),
			remove: (ids) => (ids.length === 0
				? Promise.resolve(true)
				: writeQueue('remove waiting actions', {ids}, (database) => database.write(ids.map((key): Write => ({kind: 'delete', store: 'queue', key}))))),
			hasStorage: storage !== null,
		},
		onMailboxSaved(listener) {
			savedListeners = [...savedListeners, listener];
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
					if (eraseMarker.pending() !== 'everything') {
						eraseMarker.setPending('mail');
					}
					return true;
				}
				const isAnothers = owner !== null && owner !== emailAddress;
				const scope = isAnothers ? 'everything' : eraseMarker.pending();
				if (scope !== null) {
					console.info('Saved mail: erasing what another account saved, or what should already be gone', {scope});
					await clear(database, scope);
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
