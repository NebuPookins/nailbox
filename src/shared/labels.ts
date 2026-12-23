/**
 * Whether a Gmail message (from a thread payload or a history record) carries
 * the INBOX label. A thread belongs in the local cache while any of its
 * messages does.
 */
export function isInInbox(message: {labelIds?: unknown}): boolean {
	return Array.isArray(message.labelIds) && message.labelIds.includes('INBOX');
}
