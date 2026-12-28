import type {FollowUpMessage} from '../../shared/follow_up.js';
import type {PersonDto, ThreadSummaryFields} from '../../shared/types/thread.js';

/** Whether Gmail vouched that a message really came from its From address's domain. */
export type SenderVerification = 'verified' | 'unverified';

export interface PersistedMessage {
	id: string;
	threadId?: string;
	labelIds: string[];
	internalDate: string | number;
	snippet?: string;
	payload: {
		headers: Array<{name: string; value: string}>;
		mimeType?: string;
		body?: {data?: string; size?: number};
		parts?: Array<{mimeType?: string; filename?: string; body?: {data?: string; size?: number}; parts?: unknown[]}>;
	};
	calculatedTimeToReadSeconds?: number;
}

export interface PersistedThread {
	id: string;
	historyId?: string;
	messages: PersistedMessage[];
}

export interface HideUntilRequestDto {
	type: 'timestamp';
	value: number;
	/** The thread's lastUpdated as the user saw it. */
	seenThrough?: number;
}

export interface WhenIHaveTimeRequestDto {
	type: 'when-i-have-time';
	seenThrough?: number;
}

export type HideUntilDto = HideUntilRequestDto | WhenIHaveTimeRequestDto;

export interface ThreadMessageDto {
	deleted: boolean;
	messageId: string;
	from: Array<PersonDto | null>;
	senderVerification: SenderVerification;
	to: PersonDto[];
	date: number;
	body: {
		original: string;
		html: string;
		plainText: string;
	};
	wordcount: number;
	timeToReadSeconds: number;
	attachments: Array<{
		filename: string;
		size: number;
		attachmentId: string;
	}>;
	summary?: import('./email_summary.js').EmailSummaryDto;
}

/** A message as GET /api/threads/:id/messages sends it: without the unsanitized body, which only the server needs. */
export type ListedThreadMessageDto = Omit<ThreadMessageDto, 'body'> & {
	body: Omit<ThreadMessageDto['body'], 'original'>;
};

export interface ThreadModelLike {
	_data: PersistedThread;
	id(): string;
	snippet(): string;
	messages(): Array<FollowUpMessage & {
		getReadTimeSeconds(): number;
		getInternalDate(): string;
	}>;
	senders(): PersonDto[];
	recipients(): PersonDto[];
	lastUpdated(): number;
	subject(): string;
	messageIds(): string[];
	labelIds(): string[];
	message(messageId: string): {
		_data: PersistedMessage;
	} | null;
}

/**
 * What evictThread did: removed the cached copy, found none, kept it because
 * it is newer than the evicting payload, or failed to remove it.
 */
export type EvictThreadOutcome = 'deleted' | 'absent' | 'kept' | 'failed';

export interface ThreadRepository {
	/**
	 * Removes the cached copy, e.g. after the user archived it. A save whose
	 * payload was fetched before this call is then refused; see
	 * readDeletionCount.
	 */
	deleteThread(threadId: string): Promise<boolean>;
	/**
	 * Removes the cached copy because a payload with the given historyId shows
	 * the thread left the inbox, unless the cached copy is newer. Saves of
	 * payloads older than that historyId are then refused.
	 */
	evictThread(threadId: string, historyId: string | undefined): Promise<EvictThreadOutcome>;
	listThreadIds(): Promise<string[]>;
	/**
	 * Summaries of every cached thread that can be read, kept current by the
	 * repository's own writes. Needs threadModelModule.
	 */
	listThreadSummaries(): Promise<readonly ThreadSummaryFields[]>;
	/** The cached thread's summary (see listThreadSummaries); undefined if it isn't cached or can't be read. */
	readSummary(threadId: string): Promise<ThreadSummaryFields | undefined>;
	/**
	 * Read before fetching a thread from Gmail and passed to saveThreadJson,
	 * so the save is refused if the thread was deleted meanwhile.
	 */
	readDeletionCount(threadId: string): number;
	readHistoryId(threadId: string): Promise<string | undefined>;
	readThread(threadId: string): Promise<ThreadModelLike>;
	readThreadJson(threadId: string): Promise<Partial<PersistedThread>>;
	/**
	 * Caches threadPayload unless it equals the cached copy, is older than it
	 * or than the payload that last evicted the thread, or was fetched before
	 * a deleteThread. Serialized with every other write to that thread.
	 * Resolves to whether it was saved.
	 */
	saveThreadJson(threadId: string, threadPayload: PersistedThread, options?: {deletionCountAtFetch?: number}): Promise<boolean>;
	/**
	 * Replaces the cached copy with update's result, reading and writing it in
	 * one turn among the thread's other writes. update must not mutate its
	 * argument. Resolves to whether it was written: false if the thread isn't
	 * cached, its copy is unreadable, or nothing changed.
	 */
	updateThreadJson(threadId: string, update: (thread: PersistedThread) => PersistedThread): Promise<boolean>;
	waitForPendingWrites(): Promise<number>;
}
