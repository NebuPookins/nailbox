/**
 * What the user had seen of a thread. An action that takes a thread out of
 * sight sends it, so that a reply the user hasn't seen isn't buried.
 */
import type {Mailbox} from '../shared/mailbox.js';

export interface SeenThread {
	/** Never empty: a user who saw no message of a thread can't act on it. */
	readonly messageIds: readonly [string, ...string[]];
	/** The thread's lastUpdated as of those messages. */
	readonly lastUpdated: number;
}

/** By threadId, for the members of a bundle. */
export type SeenBundle = ReadonlyMap<string, SeenThread>;

/** null if there are no messages. */
export function seenThreadOf(messageIds: readonly string[], lastUpdated: number): SeenThread | null {
	const [first, ...rest] = messageIds;
	return first === undefined ? null : {messageIds: [first, ...rest], lastUpdated};
}

/** What the thread list shows of a thread; null if the mailbox doesn't hold it. */
export function seenInMailbox(mailbox: Mailbox | null, threadId: string): SeenThread | null {
	const thread = mailbox?.threads.find((one) => one.threadId === threadId);
	return thread === undefined ? null : seenThreadOf(thread.messageIds, thread.lastUpdated);
}

/** What the thread viewer shows: the messages it displays. null until it displays one. */
export function seenInViewer(displayed: readonly {readonly messageId: string; readonly date: number}[]): SeenThread | null {
	return seenThreadOf(
		displayed.map((message) => message.messageId),
		Math.max(...displayed.map((message) => message.date)),
	);
}
