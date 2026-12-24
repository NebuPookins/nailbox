import util from 'util';

import type {Application, Request, Response} from 'express';

import {refreshSingleThreadFromGmail} from '../services/gmail_sync_service.js';
import {gmailModifyFor, settleThreadAfterLeavingInbox} from '../services/inbox_removal.js';
import {checkSeenThread, refreshRefusedThread} from '../services/unseen_refusal.js';
import {NOTHING_TO_STAR_CODE, UNSEEN_MESSAGES_CODE} from '../../shared/api_error_codes.js';
import {isInInbox} from '../../shared/labels.js';
import {RouteRefusal, sendRouteError} from './route_errors.js';
import type {ListedMessage} from '../domain/unseen_messages.js';
import type {GmailMoveThreadResponseDto} from '../types/auth.js';
import {
	normalizeGmailMoveThreadDto,
	normalizeGmailMoveThreadResponseDto,
	normalizeGmailSendMessageDto,
	normalizeRfc2822RequestDto,
	normalizeSeenMessageIdsDto,
} from '../validation/contracts.js';

export default function registerThreadActionRoutes(app: Application, dependencies: any): void {
	const {
		bundles,
		gmailSyncer,
		lastRefresheds,
		logger,
		notifyThreadsChanged,
		rfc2822Service,
		threadRepository,
		threadService,
		withGmailApi,
	} = dependencies;

	/**
	 * Runs `leaveInbox`, which takes a thread out of the inbox in Gmail, then
	 * updates the local cache (see settleThreadAfterLeavingInbox). Responds
	 * with what `leaveInbox` returned on success, or 500 if the cache couldn't
	 * be updated.
	 *
	 * If the thread has a message that isn't in the body's seenMessageIds (see
	 * unseenMessageIds), leaves it alone and responds 409. Throws without
	 * seenMessageIds, which sendRouteError answers with 400.
	 */
	async function removeThreadFromInboxAndCache(
		req: Request,
		res: Response,
		threadId: string,
		refusal: string,
		leaveInbox: (gmailRequest: any, messages: readonly ListedMessage[]) => Promise<unknown>,
	): Promise<void> {
		const {seenMessageIds} = normalizeSeenMessageIdsDto(req.body);
		const outcome = await withGmailApi(res, async (gmailRequest: any) => {
			const {messages, unseen} = await checkSeenThread({gmailRequest, threadId, seenMessageIds, logger});
			if (unseen.length > 0) {
				await refreshRefusedThread({gmailRequest, threadId, lastRefresheds, threadRepository, threadService, bundles, logger});
				return {refused: true as const};
			}
			const responseBody = await leaveInbox(gmailRequest, messages);
			const isSuccessful = await settleThreadAfterLeavingInbox({
				gmailRequest,
				threadId,
				bundles,
				lastRefresheds,
				threadRepository,
				threadService,
			});
			return {refused: false as const, responseBody, isSuccessful};
		});
		if (outcome == null) {
			return;
		}
		if (outcome.refused) {
			notifyThreadsChanged?.('thread-refresh');
			res.status(409).send({code: UNSEEN_MESSAGES_CODE, humanErrorMessage: `${refusal}: a new message arrived in this thread.`});
			return;
		}
		if (outcome.isSuccessful) {
			notifyThreadsChanged?.('thread-removed');
			res.status(200).send(outcome.responseBody);
			return;
		}
		res.sendStatus(500);
	}

	/** A leaveInbox for removeThreadFromInboxAndCache that sends one Gmail request and responds with Gmail's payload. */
	const sendGmailRequest = (gmailRequestOptions: {method: string; path: string; json?: unknown}) =>
		(gmailRequest: any): Promise<unknown> => gmailRequest(gmailRequestOptions);

	app.get('/api/threads/profile', async function(req: Request, res: Response) {
		try {
			const profile = await withGmailApi(res, async (gmailRequest: any) => {
				return gmailRequest({
					path: '/profile',
				});
			});
			if (profile == null) {
				return;
			}
			res.status(200).send(profile);
		} catch (error) {
			logger.error(util.inspect(error));
			res.sendStatus(500);
		}
	});

	app.get('/api/threads/labels', async function(req: Request, res: Response) {
		try {
			const labelsResponse = await withGmailApi(res, async (gmailRequest: any) => {
				return gmailRequest({
					path: '/labels',
				});
			});
			if (labelsResponse == null) {
				return;
			}
			const labels = Array.isArray(labelsResponse.labels) ? labelsResponse.labels : [];
			const sortKey = (label: any): string => (label.type === 'system' ? 'A' : 'B') + label.name.toLowerCase();
			res.status(200).send(labels.toSorted((a: any, b: any) => {
				const [keyA, keyB] = [sortKey(a), sortKey(b)];
				return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
			}));
		} catch (error) {
			logger.error(util.inspect(error));
			res.sendStatus(500);
		}
	});

	app.post('/api/threads/sync', async function(req: Request, res: Response) {
		try {
			const syncResult = await withGmailApi(res, (gmailRequest: any) => gmailSyncer.sync(gmailRequest));
			if (syncResult == null) {
				return;
			}
			if (Array.isArray(syncResult.changedThreadIds) && syncResult.changedThreadIds.length > 0) {
				notifyThreadsChanged?.('manual-sync');
			}
			res.status(200).send({
				changedThreadCount: syncResult.changedThreadIds.length,
				syncedThreadCount: syncResult.threadIds.length,
				results: syncResult.results,
			});
		} catch (error) {
			logger.error(util.inspect(error));
			res.sendStatus(500);
		}
	});

	/**
	 * Runs `changeFirst` (if given) against Gmail, then refreshes the cached
	 * copy of the thread from Gmail. Responds with the refresh's status.
	 */
	async function refreshThreadAndRespond(
		res: Response,
		threadId: string,
		changeFirst?: (gmailRequest: any) => Promise<unknown>,
	): Promise<void> {
		try {
			const refreshResult = await withGmailApi(res, async (gmailRequest: any) => {
				await changeFirst?.(gmailRequest);
				return refreshSingleThreadFromGmail({
					gmailRequest,
					threadId,
					lastRefresheds,
					threadRepository,
					threadService,
					bundles,
				});
			});
			if (refreshResult == null) {
				return;
			}
			if (refreshResult.changed) {
				notifyThreadsChanged?.('thread-refresh');
			}
			res.sendStatus(refreshResult.status);
		} catch (error) {
			sendRouteError(res, error, logger, `refresh${changeFirst ? ' after changing' : ''} thread ${threadId}`);
		}
	}

	app.post(/^\/api\/threads\/([a-z0-9]+)\/refresh$/, async function(req: Request, res: Response) {
		await refreshThreadAndRespond(res, req.params[0]);
	});

	app.post(/^\/api\/threads\/([a-z0-9]+)\/trash$/, async function(req: Request, res: Response) {
		const threadId = req.params[0];
		try {
			await removeThreadFromInboxAndCache(req, res, threadId, 'Not deleted', sendGmailRequest({
				method: 'POST',
				path: `/threads/${threadId}/trash`,
			}));
		} catch (error) {
			sendRouteError(res, error, logger, `trash thread ${threadId}`);
		}
	});

	app.post(/^\/api\/threads\/([a-z0-9]+)\/archive$/, async function(req: Request, res: Response) {
		const threadId = req.params[0];
		try {
			await removeThreadFromInboxAndCache(req, res, threadId, 'Not archived', sendGmailRequest({
				method: 'POST',
				path: `/threads/${threadId}/modify`,
				json: gmailModifyFor({kind: 'archive'}),
			}));
		} catch (error) {
			sendRouteError(res, error, logger, `archive thread ${threadId}`);
		}
	});

	app.post(/^\/api\/threads\/([a-z0-9]+)\/spam$/, async function(req: Request, res: Response) {
		const threadId = req.params[0];
		try {
			await removeThreadFromInboxAndCache(req, res, threadId, 'Not reported as spam', sendGmailRequest({
				method: 'POST',
				path: `/threads/${threadId}/modify`,
				json: gmailModifyFor({kind: 'spam'}),
			}));
		} catch (error) {
			sendRouteError(res, error, logger, `spam thread ${threadId}`);
		}
	});

	app.post(/^\/api\/threads\/([a-z0-9]+)\/move$/, async function(req: Request, res: Response) {
		const threadId = req.params[0];
		try {
			const {labelId, sawLabel} = normalizeGmailMoveThreadDto(req.body);
			await removeThreadFromInboxAndCache(req, res, threadId, 'Not moved', async (gmailRequest: any, messages): Promise<GmailMoveThreadResponseDto> => {
				// From Gmail's copy, not the cache, which may lack a label added
				// since the last sync. Undo must leave such a label alone. Like
				// Gmail, this counts a thread as labelled if any message is,
				// so undo leaves a partly labelled thread labelled.
				const alreadyLabelled = messages.some((message) => (message.labelIds ?? []).includes(labelId));
				// Out of the inbox and labelled, yet the user saw no label: a
				// repeat of a move whose answer was lost, so it was the move
				// that added the label.
				const isRepeat = sawLabel === false && !messages.some(isInInbox);
				await gmailRequest({
					method: 'POST',
					path: `/threads/${threadId}/modify`,
					json: gmailModifyFor({kind: 'label', labelId}),
				});
				return {addedLabelIds: alreadyLabelled && !isRepeat ? [] : [labelId]};
			});
		} catch (error) {
			sendRouteError(res, error, logger, `move thread ${threadId}`);
		}
	});

	/**
	 * Reverses a Gmail label change and refreshes the thread from Gmail so it
	 * reappears in the local cache (and inbox). Used to undo archive/move/spam.
	 * For undoing trash, pass untrash=true to call Gmail's untrash first.
	 */
	async function restoreThreadToInboxAndCache(
		res: Response,
		threadId: string,
		modifyJson: {addLabelIds?: string[]; removeLabelIds?: string[]},
		untrash: boolean = false,
	): Promise<void> {
		try {
			const result = await withGmailApi(res, async (gmailRequest: any) => {
				if (untrash) {
					await gmailRequest({
						method: 'POST',
						path: `/threads/${threadId}/untrash`,
					});
				}
				const gmailResponse = await gmailRequest({
					method: 'POST',
					path: `/threads/${threadId}/modify`,
					json: modifyJson,
				});
				const refreshResult = await refreshSingleThreadFromGmail({
					gmailRequest,
					threadId,
					lastRefresheds,
					threadRepository,
					threadService,
					bundles,
				});
				return {gmailResponse, refreshResult};
			});
			if (result == null) {
				return;
			}
			notifyThreadsChanged?.('thread-refresh');
			res.status(200).send(result);
		} catch (error) {
			sendRouteError(res, error, logger, `restore thread ${threadId} to the inbox (untrash=${untrash}, modify=${JSON.stringify(modifyJson)})`);
		}
	}

	app.post(/^\/api\/threads\/([a-z0-9]+)\/untrash$/, async function(req: Request, res: Response) {
		const threadId = req.params[0];
		await restoreThreadToInboxAndCache(res, threadId, {addLabelIds: ['INBOX']}, true);
	});

	app.post(/^\/api\/threads\/([a-z0-9]+)\/unarchive$/, async function(req: Request, res: Response) {
		const threadId = req.params[0];
		await restoreThreadToInboxAndCache(res, threadId, {addLabelIds: ['INBOX']});
	});

	// Undoes a move: back to the inbox, without the labels the move added.
	app.post(/^\/api\/threads\/([a-z0-9]+)\/unmove$/, async function(req: Request, res: Response) {
		const threadId = req.params[0];
		try {
			const {addedLabelIds} = normalizeGmailMoveThreadResponseDto(req.body);
			await restoreThreadToInboxAndCache(res, threadId, {addLabelIds: ['INBOX'], removeLabelIds: addedLabelIds});
		} catch (error) {
			sendRouteError(res, error, logger, `unmove thread ${threadId}`);
		}
	});

	app.post(/^\/api\/threads\/([a-z0-9]+)\/unspam$/, async function(req: Request, res: Response) {
		const threadId = req.params[0];
		await restoreThreadToInboxAndCache(res, threadId, {removeLabelIds: ['SPAM'], addLabelIds: ['INBOX']});
	});

	// Like Gmail's web UI, starring a thread stars only its latest message
	// (drafts and trashed messages aside), while unstarring removes the star
	// from every message. "Latest" is among those the user had seen, so that a
	// request sent late, or twice, stars the message they meant.
	const isStarrable = (message: {labelIds?: readonly string[]}): boolean =>
		!(message.labelIds ?? []).some((labelId) => labelId === 'DRAFT' || labelId === 'TRASH');
	app.post(/^\/api\/threads\/([a-z0-9]+)\/star$/, async function(req: Request, res: Response) {
		const threadId = req.params[0];
		let seen: ReadonlySet<string>;
		try {
			seen = new Set(normalizeSeenMessageIdsDto(req.body).seenMessageIds);
		} catch (error) {
			sendRouteError(res, error, logger, `star thread ${threadId}`);
			return;
		}
		await refreshThreadAndRespond(res, threadId, async (gmailRequest) => {
			// Gmail's copy, not the cache, whose labels may be behind.
			const gmailThread = await gmailRequest({
				path: `/threads/${threadId}`,
				query: {format: 'minimal'},
			});
			const messages: readonly ListedMessage[] = gmailThread.messages ?? [];
			const latestMessage = messages.findLast((message) => seen.has(message.id) && isStarrable(message));
			if (latestMessage === undefined) {
				throw new RouteRefusal({
					status: 409,
					code: NOTHING_TO_STAR_CODE,
					humanErrorMessage: 'Not starred: none of the messages you saw can be starred.',
				});
			}
			await gmailRequest({
				method: 'POST',
				path: `/messages/${latestMessage.id}/modify`,
				json: {addLabelIds: ['STARRED']},
			});
		});
	});

	app.post(/^\/api\/threads\/([a-z0-9]+)\/unstar$/, async function(req: Request, res: Response) {
		const threadId = req.params[0];
		await refreshThreadAndRespond(res, threadId, (gmailRequest) => gmailRequest({
			method: 'POST',
			path: `/threads/${threadId}/modify`,
			json: {removeLabelIds: ['STARRED']},
		}));
	});

	app.post('/api/threads/messages/send', async function(req: Request, res: Response) {
		try {
			const messagePayload = normalizeGmailSendMessageDto(req.body);
			const gmailResponse = await withGmailApi(res, async (gmailRequest: any) => {
				return gmailRequest({
					method: 'POST',
					path: '/messages/send',
					json: messagePayload,
				});
			});
			if (gmailResponse == null) {
				return;
			}
			res.status(200).send(gmailResponse);
		} catch (error) {
			const err = error as Error & {code?: string};
			if (err.code === 'INVALID_CONTRACT') {
				res.status(400).send({humanErrorMessage: err.message});
				return;
			}
			logger.error(util.inspect(error));
			res.sendStatus(500);
		}
	});

	/**
	 * Fetches an attachment's base64url data from Gmail. Responds with an error and
	 * returns null if that is not possible, so callers should just stop in that case.
	 */
	async function fetchAttachmentData(res: Response, messageId: string, attachmentId: string | undefined): Promise<string | null> {
		if (attachmentId === undefined) {
			res.sendStatus(404);
			return null;
		}
		const attachment = await withGmailApi(res, async (gmailRequest: any) => {
			return gmailRequest({path: `/messages/${messageId}/attachments/${attachmentId}`});
		});
		if (attachment == null) {
			return null;
		}
		return attachment.data;
	}

	app.get(/^\/api\/threads\/messages\/([a-z0-9]+)\/attachments\/([a-zA-Z0-9_-]+)$/, async function(req: Request, res: Response) {
		const messageId = req.params[0];
		const attachmentId = req.params[1];
		try {
			const attachment = await withGmailApi(res, async (gmailRequest: any) => {
				return gmailRequest({
					path: `/messages/${messageId}/attachments/${attachmentId}`,
				});
			});
			if (attachment == null) {
				return;
			}
			res.status(200).send(attachment);
		} catch (error) {
			logger.error(util.inspect(error));
			res.sendStatus(500);
		}
	});

	/**
	 * Serves the bytes of an inline image that an email references as `cid:<contentId>`.
	 * Only images are served, and with headers that keep the response inert should it
	 * be opened directly (an SVG, say), because it is delivered from our own origin.
	 */
	app.get(/^\/api\/threads\/([a-z0-9]+)\/messages\/([a-z0-9]+)\/cid\/(.+)$/, async function(req: Request, res: Response) {
		const [threadId, messageId, contentId] = [req.params[0], req.params[1], req.params[2]];
		try {
			const message = (await threadRepository.readThread(threadId)).message(messageId);
			const part = message ? message.findPartByContentId(contentId) : null;
			if (!part || !/^image\/[a-z0-9.+-]+$/i.test(part.mimeType)) {
				res.sendStatus(404);
				return;
			}
			const base64Data = part.body.data !== undefined
				? part.body.data
				: await fetchAttachmentData(res, messageId, part.body.attachmentId);
			if (base64Data == null) {
				return;
			}
			res.status(200)
				.type(part.mimeType)
				.set({
					'Cache-Control': 'private, max-age=86400',
					'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
					'X-Content-Type-Options': 'nosniff',
				})
				.send(Buffer.from(base64Data, 'base64url'));
		} catch (error) {
			const err = error as Error & {code?: string};
			if (err.code === 'ENOENT') {
				res.sendStatus(404);
				return;
			}
			logger.error(util.inspect(error));
			res.sendStatus(500);
		}
	});

	app.post('/api/rfc2822', async function(req: Request, res: Response) {
		try {
			const requestDto = normalizeRfc2822RequestDto(req.body);
			logger.info(util.format('/api/rfc2822 received for thread %s', requestDto.threadId));
			const encodedMessage = await rfc2822Service.buildRfc2822Message({
				threadId: requestDto.threadId,
				body: requestDto.body,
				inReplyTo: requestDto.inReplyTo,
				myEmail: requestDto.myEmail,
				logger,
			});
			res.status(200).send(encodedMessage);
		} catch (error) {
			const err = error as Error & {code?: string; status?: number; message: string};
			if (err.code === 'INVALID_CONTRACT') {
				res.status(400).send({humanErrorMessage: err.message});
				return;
			}
			if (err.code === 'ENOENT') {
				res.sendStatus(404);
				return;
			}
			if (err.status && err.message) {
				res.status(err.status).send(err.message);
				return;
			}
			logger.error(util.inspect(error));
			res.sendStatus(500);
		}
	});
}
