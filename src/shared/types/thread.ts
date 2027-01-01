import type {FollowUpFacts} from '../follow_up.js';

export interface PersonDto {
	name: string;
	email?: string;
}

export type Visibility = 'updated' | 'visible' | 'when-i-have-time' | 'hidden' | 'stale';

export interface ThreadSummaryDto {
	type: 'thread';
	threadId: string;
	senders: ReadonlyArray<Readonly<PersonDto>>;
	receivers: ReadonlyArray<Readonly<PersonDto>>;
	lastUpdated: number;
	/** When the newest message that canBeUnseen arrived, or null if there is none. */
	lastReceived: number | null;
	subject: string;
	snippet: string | null;
	messageIds: readonly string[];
	labelIds: readonly string[];
	visibility: Visibility;
	isWhenIHaveTime: boolean;
	totalTimeToReadSeconds: number;
	recentMessageReadTimeSeconds: number;
	/** Raised by the follow-up reminder: my latest message got no reply in time. */
	awaitingReply: boolean;
	/** Whether any message has Gmail's star (the STARRED label). */
	starred: boolean;
}

/**
 * The parts of a thread's summary that don't depend on the time, on
 * hideUntils or on follow-up choices, plus what the follow-up reminder needs.
 */
export type ThreadSummaryFields = Omit<ThreadSummaryDto, 'visibility' | 'isWhenIHaveTime' | 'awaitingReply' | 'starred'> & {
	followUpFacts: FollowUpFacts | null;
};

export interface BundleSummaryDto {
	type: 'bundle';
	bundleId: string;
	threadIds: readonly string[];
	senders: ReadonlyArray<Readonly<PersonDto>>;
	lastUpdated: number;
	subject: string;
	snippet: string | null;
	visibility: ThreadSummaryDto['visibility'];
	isWhenIHaveTime: boolean;
	threadCount: number;
	memberThreads: readonly ThreadSummaryDto[];
	totalTimeToReadSeconds: number;
	recentMessageReadTimeSeconds: number;
	/** Whether any member is awaiting a reply, which shows the whole bundle in "Awaiting reply". */
	awaitingReply: boolean;
	/** Whether any member is starred; one that isn't "when I have time" also shows the whole bundle in "Starred". */
	starred: boolean;
}

export type ThreadRowItem = ThreadSummaryDto | BundleSummaryDto;

export interface ThreadGroupDto {
	label: string;
	items: readonly ThreadRowItem[];
}
