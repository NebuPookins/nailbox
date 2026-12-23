import util from 'util';

import type {Application, Request, Response} from 'express';

import {isAwaitingReply, replyMessageIds} from '../../shared/follow_up.js';
import type {FollowUpRepository} from '../repositories/follow_up_repository.js';
import {refreshSingleThreadFromGmail} from '../services/gmail_sync_service.js';
import {normalizeMessageIdsDto} from '../validation/contracts.js';

/**
 * The follow-up reminder's two buttons and their Undo:
 * - "No reply needed" stops reminding me about my latest message in a thread
 *   (a later message of mine is tracked again).
 * - "Not a real reply" (e.g. on an autoreply) makes the messages that ended
 *   tracking stop counting as replies, so the thread waits for a reply again.
 */
export default function registerFollowUpRoutes(app: Application, dependencies: any): void {
	const {
		bundles,
		followUps,
		lastRefresheds,
		logger,
		notifyThreadsChanged,
		threadRepository,
		threadService,
		withGmailApi,
	}: {followUps: FollowUpRepository} & Record<string, any> = dependencies;

	function handleError(res: Response, error: unknown): void {
		const err = error as Error & {code?: string};
		if (err.code === 'INVALID_CONTRACT') {
			res.status(400).send({humanErrorMessage: err.message});
			return;
		}
		if (err.code === 'ENOENT') {
			res.sendStatus(404);
			return;
		}
		logger.error(util.inspect(error));
		res.sendStatus(500);
	}

	app.post(/^\/api\/threads\/([a-z0-9]+)\/no-reply-needed$/, async function(req: Request, res: Response) {
		const threadId = req.params[0];
		try {
			const facts = await threadService.cachedFollowUpFacts(threadId);
			if (facts === null || !isAwaitingReply(threadId, facts, followUps.read())) {
				res.status(409).send({humanErrorMessage: 'This thread is not awaiting a reply.'});
				return;
			}
			logger.info(`No reply needed in thread ${threadId} to message ${facts.latestSent.messageId}.`);
			await followUps.markNoReplyNeeded(threadId, facts.latestSent.messageId);
			notifyThreadsChanged?.('follow-up-changed');
			res.sendStatus(200);
		} catch (error) {
			handleError(res, error);
		}
	});

	app.post(/^\/api\/threads\/([a-z0-9]+)\/no-reply-needed\/undo$/, async function(req: Request, res: Response) {
		const threadId = req.params[0];
		try {
			logger.info(`Awaiting a reply in thread ${threadId} again.`);
			await followUps.clearNoReplyNeeded(threadId);
			// A thread outside the inbox may have been evicted meanwhile.
			if (await threadService.cachedFollowUpFacts(threadId) === null) {
				const refreshResult = await withGmailApi(res, (gmailRequest: any) => refreshSingleThreadFromGmail({
					gmailRequest,
					threadId,
					lastRefresheds,
					threadRepository,
					threadService,
					bundles,
				}));
				if (refreshResult == null) {
					return;
				}
				if (refreshResult.status >= 400) {
					res.sendStatus(refreshResult.status);
					return;
				}
			}
			notifyThreadsChanged?.('follow-up-changed');
			res.sendStatus(200);
		} catch (error) {
			handleError(res, error);
		}
	});

	app.post(/^\/api\/threads\/([a-z0-9]+)\/not-a-real-reply$/, async function(req: Request, res: Response) {
		const threadId = req.params[0];
		try {
			const messageIds = replyMessageIds(threadId, await threadService.cachedFollowUpFacts(threadId), followUps.read());
			if (messageIds.length === 0) {
				res.status(409).send({humanErrorMessage: 'This thread has no reply to my latest message.'});
				return;
			}
			logger.info(`Not real replies in thread ${threadId}: ${messageIds.join(', ')}.`);
			await followUps.ignoreReplies(threadId, messageIds);
			notifyThreadsChanged?.('follow-up-changed');
			res.status(200).send({messageIds});
		} catch (error) {
			handleError(res, error);
		}
	});

	app.post(/^\/api\/threads\/([a-z0-9]+)\/not-a-real-reply\/undo$/, async function(req: Request, res: Response) {
		const threadId = req.params[0];
		try {
			const {messageIds} = normalizeMessageIdsDto(req.body);
			logger.info(`Counting messages in thread ${threadId} as replies again: ${messageIds.join(', ')}.`);
			await followUps.unignoreReplies(threadId, messageIds);
			notifyThreadsChanged?.('follow-up-changed');
			res.sendStatus(200);
		} catch (error) {
			handleError(res, error);
		}
	});
}
