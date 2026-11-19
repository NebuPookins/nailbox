import {removeThreadFromBundle} from '../../../models/bundle.js';
import {refreshSingleThreadFromGmail} from './gmail_sync_service.js';

/**
 * Updates the local cache after a thread left the inbox in Gmail (archived,
 * moved, trashed or reported as spam). The thread leaves its bundle either
 * way. A thread awaiting a reply stays cached, re-read from Gmail so its
 * labels are current, since the follow-up reminder still needs it; any other
 * thread is dropped. Resolves to whether the cache was updated.
 */
export async function settleThreadAfterLeavingInbox({
	gmailRequest,
	threadId,
	bundles,
	lastRefresheds,
	threadRepository,
	threadService,
}: {
	gmailRequest: any;
	threadId: string;
	bundles: any;
	lastRefresheds: any;
	threadRepository: any;
	threadService: any;
}): Promise<boolean> {
	if (await threadService.isThreadAwaitingReply(threadId)) {
		await removeThreadFromBundle(bundles, threadId);
		const refreshResult = await refreshSingleThreadFromGmail({
			gmailRequest,
			threadId,
			lastRefresheds,
			threadRepository,
			threadService,
			bundles,
		});
		return refreshResult.status < 400;
	}
	const deleted: boolean = await threadRepository.deleteThread(threadId);
	if (deleted) {
		await removeThreadFromBundle(bundles, threadId);
	}
	return deleted;
}
