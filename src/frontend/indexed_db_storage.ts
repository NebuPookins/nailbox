/** MailStorage on IndexedDB. */
import {STORE_NAMES, type MailStorage, type StoreName} from './storage.js';

const DATABASE_NAME = 'nailbox-mail';
/** 2 added the queue store. A tab with an older version closes its connection, see onversionchange. */
const VERSION = 2;
/** Safari can leave a request unanswered for ever, which would stall all that waits for it. */
const TIME_LIMIT_MS = 5_000;

function withinTimeLimit<T>(what: string, work: Promise<T>): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`IndexedDB didn't answer in time: ${what}`)), TIME_LIMIT_MS);
		work.then(resolve, reject).finally(() => clearTimeout(timer));
	});
}

function resultOf<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
	});
}

export function createIndexedDbStorage(factory: IDBFactory): MailStorage {
	let opening: Promise<IDBDatabase> | null = null;

	function open(): Promise<IDBDatabase> {
		return new Promise<IDBDatabase>((resolve, reject) => {
			const request = factory.open(DATABASE_NAME, VERSION);
			let abandoned = false;
			request.onupgradeneeded = () => {
				STORE_NAMES
					.filter((name) => !request.result.objectStoreNames.contains(name))
					.forEach((name) => request.result.createObjectStore(name));
			};
			request.onblocked = () => {
				abandoned = true;
				reject(new Error('Opening the database is blocked by another tab'));
			};
			request.onerror = () => reject(request.error ?? new Error('Failed to open the database'));
			request.onsuccess = () => {
				const database = request.result;
				if (abandoned) {
					database.close();
					return;
				}
				database.onversionchange = () => {
					console.info('Closing the saved mail database for a newer version of Nailbox');
					database.close();
					opening = null;
				};
				database.onclose = () => {
					console.warn('The browser closed the saved mail database');
					opening = null;
				};
				resolve(database);
			};
		});
	}

	function connection(): Promise<IDBDatabase> {
		if (opening === null) {
			const attempt = withinTimeLimit('open', open());
			opening = attempt;
			attempt.catch((error: unknown) => {
				console.warn('Failed to open the saved mail database', error);
				opening = null;
			});
		}
		return opening;
	}

	/** Runs work in one transaction, resolving once that has committed. */
	async function transact<T>(stores: readonly StoreName[], mode: IDBTransactionMode, work: (transaction: IDBTransaction) => Promise<T>): Promise<T> {
		const attempt = async (): Promise<T> => {
			const transaction = (await connection()).transaction([...stores], mode);
			const committed = new Promise<void>((resolve, reject) => {
				transaction.oncomplete = () => resolve();
				transaction.onabort = () => reject(transaction.error ?? new Error('The transaction was aborted'));
				transaction.onerror = () => reject(transaction.error ?? new Error('The transaction failed'));
			});
			const [value] = await withinTimeLimit(`${mode} ${stores.join()}`, Promise.all([work(transaction), committed]));
			return value;
		};
		try {
			return await attempt();
		} catch (error) {
			if (error instanceof DOMException && error.name === 'QuotaExceededError') {
				throw error;
			}
			// iOS closes connections, e.g. while the page is in the background.
			console.warn('A saved mail transaction failed; reopening the database to try once more', {stores, mode}, error);
			const stale = opening;
			opening = null;
			stale?.then((database) => database.close(), () => {});
			return attempt();
		}
	}

	return {
		get: (store, key) => transact([store], 'readonly', (transaction) => resultOf<unknown>(transaction.objectStore(store).get(key))),
		entries: (store) => transact([store], 'readonly', async (transaction) => {
			const objects = transaction.objectStore(store);
			const [keys, values] = await Promise.all([resultOf(objects.getAllKeys()), resultOf<unknown[]>(objects.getAll())]);
			return keys.map((key, index) => [String(key), values[index]] as const);
		}),
		write: (writes) => transact([...new Set(writes.map((write) => write.store))], 'readwrite', async (transaction) => {
			writes.forEach((write) => {
				const objects = transaction.objectStore(write.store);
				if (write.kind === 'put') {
					objects.put(write.value, write.key);
				} else {
					objects.delete(write.key);
				}
			});
		}),
		update: (store, key, change) => transact([store], 'readwrite', (transaction) => new Promise<void>((resolve, reject) => {
			const objects = transaction.objectStore(store);
			const request = objects.get(key);
			request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
			// Writes from within the handler, while the transaction is still open.
			request.onsuccess = () => {
				try {
					const next = change(request.result);
					if (next !== undefined) {
						objects.put(next, key);
					}
					resolve();
				} catch (error) {
					transaction.abort();
					reject(error);
				}
			};
		})),
		clear: (stores) => transact(stores, 'readwrite', async (transaction) => {
			stores.forEach((name) => transaction.objectStore(name).clear());
		}),
	};
}
