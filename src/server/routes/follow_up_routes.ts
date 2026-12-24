import type {Application, Request, Response} from 'express';

import {isAwaitingReply, replyMessageIds} from '../../shared/follow_up.js';
import type {FollowUpRepository} from '../repositories/follow_up_repository.js';
import {refreshSingleThreadFromGmail} from '../services/gmail_sync_service.js';
import {normalizeMessageIdsDto, normalizeSeenMessageIdsDto} from '../validation/contracts.js';
import {GMAIL_NOT_FOUND, RouteRefusal, sendRouteError} from './route_errors.js';

/**
 * The follow-up reminder's two buttons and their Undo:
 * - "No reply needed" stops reminding me about my latest message in a thread
 *   (a later message of mine is tracked again).
 * - "Not a real reply" (e.g. on an autoreply) makes the messages that ended
 *   tracking stop counting as replies, so the thread waits for a reply again.
 *
 * Each may arrive late, or twice, so each names the messages the user meant.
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

	function handleError(res: Response, error: unknown, context: string): void {
		if ((error as {code?: string}).code === 'ENOENT') {
			logger.info(`Not found: ${context}.`);
			res.sendStatus(404);
			return;
		}
		sendRouteError(res, error, logger, context);
	}

	app.post(/^\/api\/threads\/([a-z0-9]+)\/no-reply-needed$/, async function(req: Request, res: Response) {
		const threadId = req.params[0];
		try {
			const seen = new Set(normalizeSeenMessageIdsDto(req.body).seenMessageIds);
			const facts = await threadService.cachedFollowUpFacts(threadId);
			const marked = followUps.read().noReplyNeeded[threadId];
			if (facts !== null && !seen.has(facts.latestSent.messageId)) {
				// What the user meant is superseded, and they haven't said this of the newer message.
				logger.info(`Leaving thread ${threadId} tracked: message ${facts.latestSent.messageId} was sent since the user asked for no reply reminder.`);
			} else if (marked !== undefined && seen.has(marked) && (facts === null || facts.latestSent.messageId === marked)) {
				logger.info(`Thread ${threadId} already needs no reply to message ${marked}.`);
			} else if (facts === null || !isAwaitingReply(threadId, facts, followUps.read())) {
				logger.info(`Refusing "No reply needed": thread ${threadId} is not awaiting a reply.`);
				res.status(409).send({humanErrorMessage: 'This thread is not awaiting a reply.'});
				return;
			} else {
				logger.info(`No reply needed in thread ${threadId} to message ${facts.latestSent.messageId}.`);
				await followUps.markNoReplyNeeded(threadId, facts.latestSent.messageId);
			}
			// Also when nothing changed, so that a client showing the change refetches.
			notifyThreadsChanged?.('follow-up-changed');
			res.sendStatus(200);
		} catch (error) {
			handleError(res, error, `"No reply needed" in thread ${threadId}`);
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
				if (refreshResult.gone) {
					throw new RouteRefusal(GMAIL_NOT_FOUND);
				}
				if (refreshResult.status >= 400) {
					logger.error(`Couldn't refresh thread ${threadId} after undoing "No reply needed": status ${refreshResult.status}.`);
					res.sendStatus(refreshResult.status);
					return;
				}
			}
			notifyThreadsChanged?.('follow-up-changed');
			res.sendStatus(200);
		} catch (error) {
			handleError(res, error, `undo "No reply needed" in thread ${threadId}`);
		}
	});

	app.post(/^\/api\/threads\/([a-z0-9]+)\/not-a-real-reply$/, async function(req: Request, res: Response) {
		const threadId = req.params[0];
		try {
			const requested = normalizeMessageIdsDto(req.body).messageIds;
			const facts = await threadService.cachedFollowUpFacts(threadId);
			const state = followUps.read();
			// Already ignored ones count, so that a repeat succeeds.
			const ignorable = new Set([...replyMessageIds(threadId, facts, state), ...(state.notRealReplies[threadId] ?? [])]);
			const messageIds = [...new Set(requested)].filter((messageId) => ignorable.has(messageId));
			if (messageIds.length === 0) {
				logger.info(`Refusing "Not a real reply" in thread ${threadId}: none of ${requested.join(', ')} is a reply to my latest message.`);
				res.status(409).send({humanErrorMessage: 'This thread has no reply to my latest message.'});
				return;
			}
			logger.info(`Not real replies in thread ${threadId}: ${messageIds.join(', ')}.`);
			await followUps.ignoreReplies(threadId, messageIds);
			notifyThreadsChanged?.('follow-up-changed');
			res.status(200).send({messageIds});
		} catch (error) {
			handleError(res, error, `"Not a real reply" in thread ${threadId}`);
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
			handleError(res, error, `undo "Not a real reply" in thread ${threadId}`);
		}
	});
}
