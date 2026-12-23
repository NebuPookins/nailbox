/**
 * The check made before a thread leaves the inbox, and what is done when it
 * refuses.
 */
import util from 'util';

import {unseenMessageIds, type ListedMessage} from '../domain/unseen_messages.js';
import {refreshSingleThreadFromGmail} from './gmail_sync_service.js';

export const UNSEEN_MESSAGES_CODE = 'UNSEEN_MESSAGES';

/**
 * Reads the thread from Gmail (not the cache, which may lack a reply that just
 * arrived) and says which of its messages the user hasn't seen. Refusals are
 * logged. Rejects as Gmail does, e.g. with status 404 if the thread is gone.
 */
export async function checkSeenThread({gmailRequest, threadId, seenMessageIds, logger}: {
	gmailRequest: any;
	threadId: string;
	seenMessageIds: readonly string[];
	logger: {info(message: string): void};
}): Promise<{messages: readonly ListedMessage[]; unseen: readonly string[]}> {
	const gmailThread = await gmailRequest({
		path: `/threads/${threadId}`,
		query: {format: 'minimal'},
	});
	const messages: readonly ListedMessage[] = gmailThread.messages ?? [];
	const unseen = unseenMessageIds(messages, seenMessageIds);
	if (unseen.length > 0) {
		logger.info(`Leaving thread ${threadId} in the inbox: the user hasn't seen message(s) ${unseen.join(', ')}. Seen: ${seenMessageIds.join(', ')}.`);
	}
	return {messages, unseen};
}

/**
 * Brings the cached copy of a refused thread up to date, so clients can show
 * what is new. A failure is logged rather than thrown, as the refusal stands
 * either way and the next sync retries.
 */
export async function refreshRefusedThread({logger, ...refresh}: Parameters<typeof refreshSingleThreadFromGmail>[0] & {
	logger: {error(message: string): void};
}): Promise<void> {
	try {
		const {status} = await refreshSingleThreadFromGmail(refresh);
		if (status >= 400) {
			logger.error(`Failed to refresh refused thread ${refresh.threadId}: status ${status}.`);
		}
	} catch (error) {
		logger.error(`Failed to refresh refused thread ${refresh.threadId}: ${util.inspect(error)}`);
	}
}
