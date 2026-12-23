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
