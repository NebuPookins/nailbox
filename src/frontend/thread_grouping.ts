import type { ConditionType } from '../shared/types/grouping_rules.js';
import type { PersonDto, ThreadGroupDto } from '../shared/types/thread.js';

export const CONDITION_TYPE_CONTAINS_LABELS: Record<ConditionType, string> = {
	sender_name: 'Sender name contains',
	sender_email: 'Sender email contains',
	subject: 'Subject contains',
};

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
}

/** Which thread's star was clicked, and whether it should now be starred. */
export interface SetStarredPayload {
	threadId: string;
	starred: boolean;
}

/** The parts of a ThreadGroupDto that the thread list shows. */
export type ThreadListGroup = Pick<ThreadGroupDto, 'label' | 'items'>;
