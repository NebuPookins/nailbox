/**
 * The little of a database that saved_mail needs, implemented on IndexedDB in
 * the browser and in memory in tests. Every method rejects on failure.
 */

export type StoreName = 'mailbox' | 'settings' | 'threadIndex' | 'threads' | 'queue';

/** The stores that hold the mail, as opposed to the actions waiting to be sent. */
export const MAIL_STORES: readonly StoreName[] = ['mailbox', 'settings', 'threadIndex', 'threads'];
export const STORE_NAMES: readonly StoreName[] = [...MAIL_STORES, 'queue'];

export type Write =
	| {readonly kind: 'put'; readonly store: StoreName; readonly key: string; readonly value: unknown}
	| {readonly kind: 'delete'; readonly store: StoreName; readonly key: string};

export interface MailStorage {
	/** undefined if there is no such record. */
	get(store: StoreName, key: string): Promise<unknown>;
	entries(store: StoreName): Promise<ReadonlyArray<readonly [string, unknown]>>;
	/** All in one transaction. */
	write(writes: readonly Write[]): Promise<void>;
	/**
	 * Replaces the record with what change makes of it, in one transaction, so
	 * that another tab can't write in between. undefined leaves it as it is.
	 */
	update(store: StoreName, key: string, change: (existing: unknown) => unknown): Promise<void>;
	/** Deletes every record of these stores, in one transaction. */
	clear(stores: readonly StoreName[]): Promise<void>;
}
