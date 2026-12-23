/**
 * Whether a Gmail message (from a thread payload or a history record) carries
 * the INBOX label. A thread belongs in the local cache while any of its
 * messages does.
 */
export function isInInbox(message: {labelIds?: unknown}): boolean {
	return Array.isArray(message.labelIds) && message.labelIds.includes('INBOX');
}

/** Whether Gmail's star is on the message, or on any message of the thread (whose labels are its messages' union). */
export function isStarred(message: {labelIds?: unknown}): boolean {
	return Array.isArray(message.labelIds) && message.labelIds.includes('STARRED');
}

// My own mail from another client, drafts, and messages already deleted can't
// be buried by something the user does to the thread.
const NEVER_NEWS_LABEL_IDS: readonly string[] = ['SENT', 'DRAFT', 'TRASH'];

/**
 * Whether a message can be news the user hasn't seen: one from someone else
 * that isn't deleted.
 */
export function canBeUnseen(message: {labelIds?: readonly string[]}): boolean {
	return !(message.labelIds ?? []).some((labelId) => NEVER_NEWS_LABEL_IDS.includes(labelId));
}
