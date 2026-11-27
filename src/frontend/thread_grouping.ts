import type { PersonDto } from '../server/types/thread.js';

type Visibility = 'updated' | 'visible' | 'when-i-have-time' | 'stale' | 'hidden';
export type SortType = 'mostRecent' | 'shortest';
export type ConditionType = 'sender_name' | 'sender_email' | 'subject';

export const CONDITION_TYPE_CONTAINS_LABELS: Record<ConditionType, string> = {
	sender_name: 'Sender name contains',
	sender_email: 'Sender email contains',
	subject: 'Subject contains',
};

interface Person {
	name: string;
	email: string;
}

export interface ThreadSummary {
	type?: 'thread';
	threadId: string;
	senders: Person[];
	receivers: Person[];
	lastUpdated: number;
	subject: string;
	snippet: string | null;
	messageIds: string[];
	labelIds: string[];
	visibility: Visibility;
	totalTimeToReadSeconds: number;
	recentMessageReadTimeSeconds: number;
	/** Raised by the follow-up reminder: nobody replied to my latest message in time. */
	awaitingReply: boolean;
	/** Whether any message has Gmail's star. */
	starred: boolean;
}

export interface BundleSummary {
	type: 'bundle';
	bundleId: string;
	threadIds: string[];
	senders: Person[];
	lastUpdated: number;
	subject?: string;
	snippet?: string | null;
	visibility: Visibility;
	threadCount: number;
	memberThreads?: ThreadSummary[];
	totalTimeToReadSeconds: number;
	recentMessageReadTimeSeconds: number;
	/** Whether any member is awaiting a reply. */
	awaitingReply: boolean;
	/** Whether any member is starred; the bundle itself can't be starred. */
	starred: boolean;
}

export type ThreadRowItem = ThreadSummary | BundleSummary;

/** What the thread list hands to the thread viewer when a row is opened. */
export interface ThreadOpenPayload {
	threadId: string;
	subject: string;
	snippet: string;
	senders: PersonDto[];
	receivers: PersonDto[];
	/** Whether the thread is in the Gmail inbox; Done, Delete, Label and Spam are only offered then. */
	inInbox: boolean;
}

/** Which raised thread "No reply needed" was pressed on. */
export interface NoReplyNeededPayload {
	threadId: string;
	/** A thread outside the inbox leaves the list; one in it stays in its usual group. */
	inInbox: boolean;
}

/** Which thread's star was clicked, and whether it should now be starred. */
export interface SetStarredPayload {
	threadId: string;
	starred: boolean;
}

export interface ThreadGroup {
	label: string;
	items: ThreadRowItem[];
	sortType?: SortType;
}

export interface GroupingCondition {
	type: ConditionType;
	value: string;
}

export interface GroupingRule {
	name: string;
	priority: number;
	sortType: SortType;
	conditions: GroupingCondition[];
}

export interface GroupingRulesConfig {
	rules: GroupingRule[];
}
