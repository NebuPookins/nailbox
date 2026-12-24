import util from 'util';

import type {Application, Request, Response} from 'express';

import {gmailModifyFor, settleThreadAfterLeavingInbox} from '../services/inbox_removal.js';
import {checkSeenThread, refreshRefusedThread} from '../services/unseen_refusal.js';
import {isBundleId} from '../../shared/bundle_id.js';
import {isInInbox} from '../../shared/labels.js';
import {
	normalizeBundleSeenMessageIdsDto,
	normalizeBundleSeenThroughDto,
	normalizeGmailMoveThreadDto,
	normalizeHideUntilDto,
} from '../validation/contracts.js';
import {isRetryable, sendRouteError} from './route_errors.js';

function validateBundleThreadIds(value: unknown): {threadIds?: string[]; humanErrorMessage?: string} {
	if (!value || !Array.isArray((value as {threadIds?: unknown}).threadIds)) {
		return {humanErrorMessage: 'threadIds must be an array of at least 2 thread IDs.'};
	}
	const threadIds = (value as {threadIds: unknown[]}).threadIds;
	if (threadIds.length < 2) {
		return {humanErrorMessage: 'threadIds must be an array of at least 2 thread IDs.'};
	}
	if (!threadIds.every((id) => typeof id === 'string')) {
		return {humanErrorMessage: 'All threadIds must be strings.'};
	}
	if (new Set(threadIds).size !== threadIds.length) {
		return {humanErrorMessage: 'threadIds must not contain duplicates.'};
	}
	return {threadIds};
}

export default function registerBundleRoutes(app: Application, dependencies: any): void {
	const {
		bundles,
		hideUntils,
		lastRefresheds,
		logger,
		notifyThreadsChanged,
		threadRepository,
		threadService,
		withGmailApi,
	} = dependencies;

	/**
	 * The bundle's members that are in the inbox. A member outside it (one
	 * only listed because it is awaiting a reply) is left alone by Archive all
	 * and Label all, as their Undo puts threads back in the inbox.
	 */
	async function inboxThreadIdsOf(bundle: {threadIds: string[]}): Promise<string[]> {
		const inInbox = await Promise.all(bundle.threadIds.map(async (threadId) => {
			const summary = await threadRepository.readSummary(threadId);
			// Not cached (e.g. evicted meanwhile): treated as in the inbox, as before.
			return summary === undefined || isInInbox(summary);
		}));
		return bundle.threadIds.filter((_threadId, index) => inInbox[index]);
	}

	/**
	 * Ids of bundles that weren't created, too few of their threads being left,
	 * so that a later edit, which may add threads, still makes them. Forgotten
	 * on restart, after which such an edit is told there is no such bundle.
	 */
	const declinedBundleIds = new Set<string>();

	/** The threads that are still cached; one that isn't has left the inbox since the client chose it. */
	async function cachedAmong(threadIds: readonly string[]): Promise<ReadonlySet<string>> {
		const cached = await Promise.all(threadIds.map(async (threadId) => await threadRepository.readSummary(threadId) !== undefined));
		return new Set(threadIds.filter((_threadId, index) => cached[index]));
	}

	type ThreadAttempt =
		| {kind: 'left'; threadId: string}
		/** Out of the inbox before this request, so that Undo must not put it there. */
		| {kind: 'already-out'; threadId: string}
		| {kind: 'unseen'; threadId: string}
		| {kind: 'failed'; threadId: string; error: unknown};

	/**
	 * Runs the Gmail change on each thread the client listed, then updates the
	 * cache for those out of the inbox; they leave any bundle, which dissolves
	 * once fewer than 2 remain. The listed threads are acted on whether or not
	 * the bundle still holds them (or exists), as the request may be a repeat,
	 * or arrive late. A thread with unseen messages (see unseenMessageIds) is
	 * skipped, as is an inbox member of the bundle that isn't listed. One that
	 * already left the inbox, or that Gmail no longer has, counts as done; one
	 * that had left still gets the label.
	 *
	 * Responds 200 with the ids of the threads that left the inbox (threadIds),
	 * those of them that already had (alreadyOutThreadIds), those skipped
	 * (skippedThreadIds), those that failed to change in Gmail
	 * (failedThreadIds), and those of the failed that may succeed later
	 * (retryableThreadIds). If a change failed and none left the inbox, the
	 * failure is thrown instead, as for any failed request.
	 */
	async function removeListedThreadsFromInbox(
		res: Response,
		bundleId: string,
		describe: string,
		modifyJson: {removeLabelIds: string[]; addLabelIds?: string[]},
		seenByThreadId: ReadonlyMap<string, readonly string[]>,
	): Promise<void> {
		const bundle = bundles.getBundle(bundleId);
		const unsent = bundle ? (await inboxThreadIdsOf(bundle)).filter((threadId) => !seenByThreadId.has(threadId)) : [];
		if (unsent.length > 0) {
			logger.info(`${describe} bundle ${bundleId}: skipping thread(s) ${unsent.join(', ')}, as the client didn't say what it had seen of them.`);
		}
		const outcome = await withGmailApi(res, async (gmailRequest: any) => {
			const attempts = await Promise.all([...seenByThreadId].map(async ([threadId, seenMessageIds]): Promise<ThreadAttempt> => {
				try {
					const {messages, unseen} = await checkSeenThread({gmailRequest, threadId, seenMessageIds, logger});
					const isAlreadyOut = !messages.some(isInInbox);
					// Safe to repeat, and a thread that left some other way still needs the label.
					if (isAlreadyOut && modifyJson.addLabelIds === undefined) {
						logger.info(`${describe} thread ${threadId} (bundle ${bundleId}): already out of the inbox.`);
						return {kind: 'already-out', threadId};
					}
					if (unseen.length > 0) {
						return {kind: 'unseen', threadId};
					}
					logger.info(`${describe} thread ${threadId} (bundle ${bundleId}).`);
					await gmailRequest({
						method: 'POST',
						path: `/threads/${threadId}/modify`,
						json: modifyJson,
					});
					return {kind: isAlreadyOut ? 'already-out' : 'left', threadId};
				} catch (error) {
					if ((error as {status?: number}).status === 404) {
						logger.info(`${describe} thread ${threadId} (bundle ${bundleId}): Gmail no longer has it.`);
						return {kind: 'left', threadId};
					}
					logger.error(`${describe} thread ${threadId} (bundle ${bundleId}) failed. modify=${JSON.stringify(modifyJson)} seen=${seenMessageIds.join(', ')} ${util.inspect(error)}`);
					return {kind: 'failed', threadId, error};
				}
			}));
			const idsOf = (kind: ThreadAttempt['kind']): string[] => attempts.filter((attempt) => attempt.kind === kind).map((attempt) => attempt.threadId);
			const left = attempts.filter((attempt) => attempt.kind === 'left' || attempt.kind === 'already-out').map((attempt) => attempt.threadId);
			const failures = attempts.flatMap((attempt) => (attempt.kind === 'failed' ? [attempt] : []));
			if (failures.length > 0 && left.length === 0) {
				throw failures[0].error;
			}
			const unseen = idsOf('unseen');
			// One at a time, as each one may save the bundles file.
			for (const threadId of unseen) {
				await refreshRefusedThread({gmailRequest, threadId, lastRefresheds, threadRepository, threadService, bundles, logger});
			}
			for (const threadId of left) {
				// The thread has left the inbox whether or not this succeeds, so a
				// failure is only logged; the next sync brings the cache up to date.
				try {
					const settled = await settleThreadAfterLeavingInbox({
						gmailRequest,
						threadId,
						bundles,
						lastRefresheds,
						threadRepository,
						threadService,
					});
					if (!settled) {
						logger.error(`${describe} thread ${threadId} (bundle ${bundleId}): out of the inbox in Gmail, but the cache couldn't be updated.`);
					}
				} catch (error) {
					logger.error(`${describe} thread ${threadId} (bundle ${bundleId}): out of the inbox in Gmail, but updating the cache failed. ${util.inspect(error)}`);
				}
			}
			return {
				threadIds: left,
				alreadyOutThreadIds: idsOf('already-out'),
				skippedThreadIds: [...unseen, ...unsent],
				failedThreadIds: idsOf('failed'),
				retryableThreadIds: failures.filter(({error}) => isRetryable(error)).map(({threadId}) => threadId),
			};
		});
		if (outcome == null) {
			return;
		}
		notifyThreadsChanged?.('bundle-removed');
		res.status(200).send(outcome);
	}

	app.get('/api/bundles', function(req: Request, res: Response) {
		try {
			res.status(200).type('application/json').send(bundles.listBundles());
		} catch (error) {
			sendRouteError(res, error, logger, 'list bundles');
		}
	});

	app.post('/api/bundles', async function(req: Request, res: Response) {
		try {
			const validation = validateBundleThreadIds(req.body);
			if (!validation.threadIds) {
				res.status(400).send({humanErrorMessage: validation.humanErrorMessage});
				return;
			}
			const requested = validation.threadIds;
			// Optional: the client's choice of id, so it can show the bundle before this responds.
			const requestedId: unknown = req.body.bundleId;
			if (requestedId !== undefined && !isBundleId(requestedId)) {
				res.status(400).send({humanErrorMessage: 'bundleId must be "bnd_" followed by 16 hex digits.'});
				return;
			}
			const cached = await cachedAmong(requested);
			// Read after the await, so that nothing changes it before it is created.
			const existing = requestedId === undefined ? null : bundles.getBundle(requestedId);
			if (existing) {
				// A repeat of the request that created it succeeds without creating it
				// again. That left out the threads which weren't cached.
				const isSameBundle = existing.threadIds.every((threadId: string) => requested.includes(threadId))
					&& requested.every((threadId) => existing.threadIds.includes(threadId) || !cached.has(threadId));
				if (!isSameBundle) {
					res.status(409).send({humanErrorMessage: `Bundle ${requestedId} already exists with other threads.`});
					return;
				}
				res.status(200).type('application/json').send({bundleId: requestedId});
				return;
			}
			const threadIds = requested.filter((threadId) => cached.has(threadId));
			if (threadIds.length < 2) {
				logger.info(`Not creating a bundle of ${requested.join(', ')}: fewer than 2 of them are still cached.`);
				if (requestedId !== undefined) {
					declinedBundleIds.add(requestedId);
				}
				res.status(200).type('application/json').send({});
				return;
			}
			// Check that none of the threadIds are already in a bundle
			for (const threadId of threadIds) {
				if (bundles.getBundleForThread(threadId)) {
					res.status(409).send({humanErrorMessage: `Thread ${threadId} is already in a bundle.`});
					return;
				}
			}
			const bundleId = bundles.createBundle(threadIds, requestedId);
			await bundles.save();
			logger.info(`Created bundle ${bundleId} with threads: ${threadIds.join(', ')}`);
			res.status(201).type('application/json').send({bundleId});
		} catch (error) {
			sendRouteError(res, error, logger, `create a bundle with ${JSON.stringify(req.body)}`);
		}
	});

	app.put('/api/bundles/:bundleId', async function(req: Request<{bundleId: string}>, res: Response) {
		const {bundleId} = req.params;
		try {
			const validation = validateBundleThreadIds(req.body);
			if (!validation.threadIds) {
				res.status(400).send({humanErrorMessage: validation.humanErrorMessage});
				return;
			}
			const requested = validation.threadIds;
			// Optional: bundles to merge into this one (their threads are absorbed, then they are deleted)
			const mergeBundleIds: string[] = Array.isArray(req.body.mergeBundleIds)
				? req.body.mergeBundleIds.filter((id: unknown) => typeof id === 'string')
				: [];
			const mergeBundleIdSet = new Set(mergeBundleIds);
			const cached = await cachedAmong(requested);
			// Read after the await, so that nothing changes it before it is updated.
			const bundle = bundles.getBundle(bundleId);
			const isDeclined = !bundle && declinedBundleIds.has(bundleId);
			if (!bundle && !isDeclined) {
				// Dissolved, with nothing left for this edit to group.
				if (cached.size < 2) {
					logger.info(`Not updating bundle ${bundleId}: it is gone, as are its threads.`);
					res.sendStatus(200);
					return;
				}
				logger.info(`Not updating bundle ${bundleId}: there is no such bundle.`);
				res.status(404).send({humanErrorMessage: 'This bundle no longer exists.'});
				return;
			}
			const threadIds = requested.filter((threadId) => {
				const holder = bundles.getBundleForThread(threadId);
				return cached.has(threadId)
					|| (bundle?.threadIds.includes(threadId) ?? false)
					|| (holder !== null && mergeBundleIdSet.has(holder.bundleId));
			});
			// Only check newly added threads for conflicts with OTHER bundles (excluding merge targets)
			for (const threadId of threadIds) {
				if (!bundle?.threadIds.includes(threadId)) {
					const existing = bundles.getBundleForThread(threadId);
					if (existing && existing.bundleId !== bundleId && !mergeBundleIdSet.has(existing.bundleId)) {
						res.status(409).send({humanErrorMessage: `Thread ${threadId} is already in another bundle.`});
						return;
					}
				}
			}
			if (threadIds.length < 2) {
				// Still declined, so leave the bundles it would have merged as they are.
				if (isDeclined) {
					res.sendStatus(200);
					return;
				}
				bundles.deleteBundle(bundleId);
			} else if (isDeclined) {
				declinedBundleIds.delete(bundleId);
				bundles.createBundle(threadIds, bundleId);
			} else {
				bundles.updateBundle(bundleId, threadIds);
			}
			for (const mergeId of mergeBundleIds) {
				if (mergeId !== bundleId && bundles.getBundle(mergeId)) {
					bundles.deleteBundle(mergeId);
					logger.info(`Merged bundle ${mergeId} into ${bundleId}.`);
				}
			}
			await bundles.save();
			logger.info(`Updated bundle ${bundleId} to threads ${threadIds.join(', ')} (requested ${requested.join(', ')}).`);
			res.sendStatus(200);
		} catch (error) {
			sendRouteError(res, error, logger, `update bundle ${bundleId} with ${JSON.stringify(req.body)}`);
		}
	});

	app.delete('/api/bundles/:bundleId', async function(req: Request<{bundleId: string}>, res: Response) {
		const {bundleId} = req.params;
		try {
			declinedBundleIds.delete(bundleId);
			const bundle = bundles.getBundle(bundleId);
			if (!bundle) {
				// Already dissolved, e.g. by an earlier copy of this request.
				res.status(200).send({threadIds: []});
				return;
			}
			const ungroupedThreadIds = [...bundle.threadIds];
			bundles.deleteBundle(bundleId);
			await bundles.save();
			logger.info(`Dissolved bundle ${bundleId}.`);
			res.status(200).send({threadIds: ungroupedThreadIds});
		} catch (error) {
			sendRouteError(res, error, logger, `delete bundle ${bundleId}`);
		}
	});

	app.put('/api/bundles/:bundleId/hideUntil', async function(req: Request, res: Response) {
		const {bundleId} = req.params;
		try {
			const hideUntil = normalizeHideUntilDto(req.body);
			const seenThroughByThreadId = normalizeBundleSeenThroughDto(req.body);
			// Hiding a member the client didn't list could bury a message the user
			// hasn't seen. Listed threads are hidden whether or not the bundle
			// still holds them, as the request may arrive late.
			const unlisted: string[] = bundles.getBundle(bundleId)?.threadIds.filter((threadId: string) => !seenThroughByThreadId.has(threadId)) ?? [];
			if (unlisted.length > 0) {
				logger.info(`Not hiding thread(s) ${unlisted.join(', ')} (bundle ${bundleId}): the client didn't say how far the user had seen.`);
			}
			await Promise.all([...seenThroughByThreadId].map(([threadId, seenThrough]) => {
				switch (hideUntil.type) {
					case 'timestamp':
						logger.info(`Hiding thread ${threadId} (bundle ${bundleId}) until timestamp ${hideUntil.value}.`);
						return hideUntils.hideUntilTimestamp(threadId, hideUntil.value, seenThrough);
					case 'when-i-have-time':
						logger.info(`Hiding thread ${threadId} (bundle ${bundleId}) until I have time.`);
						return hideUntils.hideUntilIHaveTime(threadId, seenThrough);
				}
			}));
			notifyThreadsChanged?.('bundle-hidden');
			res.sendStatus(200);
		} catch (error) {
			sendRouteError(res, error, logger, `hide bundle ${bundleId}`);
		}
	});

	app.post('/api/bundles/:bundleId/label', async function(req: Request<{bundleId: string}>, res: Response) {
		const {bundleId} = req.params;
		try {
			const {labelId} = normalizeGmailMoveThreadDto(req.body);
			const {seenByThreadId} = normalizeBundleSeenMessageIdsDto(req.body);
			await removeListedThreadsFromInbox(res, bundleId, `Labeling with label ${labelId}`, gmailModifyFor({kind: 'label', labelId}), seenByThreadId);
		} catch (error) {
			sendRouteError(res, error, logger, `label bundle ${bundleId}`);
		}
	});

	app.post('/api/bundles/:bundleId/archive', async function(req: Request<{bundleId: string}>, res: Response) {
		const {bundleId} = req.params;
		try {
			const {seenByThreadId} = normalizeBundleSeenMessageIdsDto(req.body);
			await removeListedThreadsFromInbox(res, bundleId, 'Archiving', gmailModifyFor({kind: 'archive'}), seenByThreadId);
		} catch (error) {
			sendRouteError(res, error, logger, `archive bundle ${bundleId}`);
		}
	});
}
