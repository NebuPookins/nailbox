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

	type MemberAttempt =
		| {kind: 'left'; threadId: string}
		| {kind: 'unseen'; threadId: string}
		| {kind: 'failed'; threadId: string; error: unknown};

	/**
	 * Runs the Gmail change on each of the bundle's inbox members, then
	 * updates the cache for those it took out of the inbox; they leave the
	 * bundle, which dissolves once fewer than 2 remain. A member with unseen
	 * messages (see unseenMessageIds), or missing from seenByThreadId, is
	 * skipped.
	 *
	 * Responds 200 with the ids of the members that left the inbox (threadIds),
	 * were skipped (skippedThreadIds) and failed to change in Gmail
	 * (failedThreadIds). If a change failed and none left the inbox, the
	 * failure is thrown instead, as for any failed request.
	 */
	async function removeBundleMembersFromInbox(
		res: Response,
		bundle: {bundleId: string; threadIds: string[]},
		describe: string,
		modifyJson: {removeLabelIds: string[]; addLabelIds?: string[]},
		seenByThreadId: ReadonlyMap<string, readonly string[]>,
	): Promise<void> {
		const threadIds = await inboxThreadIdsOf(bundle);
		const unsent = threadIds.filter((threadId) => !seenByThreadId.has(threadId));
		if (unsent.length > 0) {
			logger.info(`${describe} bundle ${bundle.bundleId}: skipping thread(s) ${unsent.join(', ')}, as the client didn't say what it had seen of them.`);
		}
		const outcome = await withGmailApi(res, async (gmailRequest: any) => {
			const attempts = await Promise.all(threadIds.flatMap((threadId) => {
				const seenMessageIds = seenByThreadId.get(threadId);
				if (seenMessageIds === undefined) {
					return [];
				}
				return [(async (): Promise<MemberAttempt> => {
					try {
						const {unseen} = await checkSeenThread({gmailRequest, threadId, seenMessageIds, logger});
						if (unseen.length > 0) {
							return {kind: 'unseen', threadId};
						}
						logger.info(`${describe} thread ${threadId} (bundle ${bundle.bundleId}).`);
						await gmailRequest({
							method: 'POST',
							path: `/threads/${threadId}/modify`,
							json: modifyJson,
						});
						return {kind: 'left', threadId};
					} catch (error) {
						logger.error(`${describe} thread ${threadId} (bundle ${bundle.bundleId}) failed. modify=${JSON.stringify(modifyJson)} seen=${seenMessageIds.join(', ')} ${util.inspect(error)}`);
						return {kind: 'failed', threadId, error};
					}
				})()];
			}));
			const idsOf = (kind: MemberAttempt['kind']): string[] => attempts.filter((attempt) => attempt.kind === kind).map((attempt) => attempt.threadId);
			const left = idsOf('left');
			const failure = attempts.find((attempt) => attempt.kind === 'failed');
			if (failure !== undefined && left.length === 0) {
				throw failure.error;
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
						logger.error(`${describe} thread ${threadId} (bundle ${bundle.bundleId}): changed in Gmail, but the cache couldn't be updated.`);
					}
				} catch (error) {
					logger.error(`${describe} thread ${threadId} (bundle ${bundle.bundleId}): changed in Gmail, but updating the cache failed. ${util.inspect(error)}`);
				}
			}
			return {threadIds: left, skippedThreadIds: [...unseen, ...unsent], failedThreadIds: idsOf('failed')};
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
			logger.error(util.inspect(error));
			res.sendStatus(500);
		}
	});

	app.post('/api/bundles', async function(req: Request, res: Response) {
		try {
			const validation = validateBundleThreadIds(req.body);
			if (!validation.threadIds) {
				res.status(400).send({humanErrorMessage: validation.humanErrorMessage});
				return;
			}
			const {threadIds} = validation;
			// Optional: the client's choice of id, so it can show the bundle before this responds.
			const requestedId: unknown = req.body.bundleId;
			if (requestedId !== undefined && !isBundleId(requestedId)) {
				res.status(400).send({humanErrorMessage: 'bundleId must be "bnd_" followed by 16 hex digits.'});
				return;
			}
			const existing = requestedId === undefined ? null : bundles.getBundle(requestedId);
			if (existing) {
				// A repeat of the request that created it succeeds without creating it again.
				const isSameBundle = existing.threadIds.length === threadIds.length
					&& threadIds.every((threadId) => existing.threadIds.includes(threadId));
				if (!isSameBundle) {
					res.status(409).send({humanErrorMessage: `Bundle ${requestedId} already exists with other threads.`});
					return;
				}
				res.status(200).type('application/json').send({bundleId: requestedId});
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
			logger.error(util.inspect(error));
			res.sendStatus(500);
		}
	});

	app.put('/api/bundles/:bundleId', async function(req: Request, res: Response) {
		const {bundleId} = req.params;
		try {
			const bundle = bundles.getBundle(bundleId);
			if (!bundle) {
				res.sendStatus(404);
				return;
			}
			const validation = validateBundleThreadIds(req.body);
			if (!validation.threadIds) {
				res.status(400).send({humanErrorMessage: validation.humanErrorMessage});
				return;
			}
			const {threadIds} = validation;
			const body = req.body;
			// Optional: bundles to merge into this one (their threads are absorbed, then they are deleted)
			const mergeBundleIds: string[] = Array.isArray(body.mergeBundleIds)
				? body.mergeBundleIds.filter((id: unknown) => typeof id === 'string')
				: [];
			const mergeBundleIdSet = new Set(mergeBundleIds);
			// Only check newly added threads for conflicts with OTHER bundles (excluding merge targets)
			for (const threadId of threadIds) {
				if (!bundle.threadIds.includes(threadId)) {
					const existing = bundles.getBundleForThread(threadId);
					if (existing && existing.bundleId !== bundleId && !mergeBundleIdSet.has(existing.bundleId)) {
						res.status(409).send({humanErrorMessage: `Thread ${threadId} is already in another bundle.`});
						return;
					}
				}
			}
			bundles.updateBundle(bundleId, threadIds);
			for (const mergeId of mergeBundleIds) {
				if (bundles.getBundle(mergeId)) {
					bundles.deleteBundle(mergeId);
					logger.info(`Merged bundle ${mergeId} into ${bundleId}.`);
				}
			}
			await bundles.save();
			logger.info(`Updated bundle ${bundleId} threadIds.`);
			res.sendStatus(200);
		} catch (error) {
			logger.error(util.inspect(error));
			res.sendStatus(500);
		}
	});

	app.delete('/api/bundles/:bundleId', async function(req: Request, res: Response) {
		const {bundleId} = req.params;
		try {
			const bundle = bundles.getBundle(bundleId);
			if (!bundle) {
				res.sendStatus(404);
				return;
			}
			const ungroupedThreadIds = [...bundle.threadIds];
			bundles.deleteBundle(bundleId);
			await bundles.save();
			logger.info(`Dissolved bundle ${bundleId}.`);
			res.status(200).send({threadIds: ungroupedThreadIds});
		} catch (error) {
			logger.error(util.inspect(error));
			res.sendStatus(500);
		}
	});

	app.put('/api/bundles/:bundleId/hideUntil', async function(req: Request, res: Response) {
		const {bundleId} = req.params;
		try {
			const bundle = bundles.getBundle(bundleId);
			if (!bundle) {
				res.sendStatus(404);
				return;
			}
			const hideUntil = normalizeHideUntilDto(req.body);
			const seenThroughByThreadId = normalizeBundleSeenThroughDto(req.body);
			await Promise.all(bundle.threadIds.map((threadId: string) => {
				const seenThrough = seenThroughByThreadId.get(threadId);
				if (seenThrough === undefined) {
					// Hiding it could bury a message the user hasn't seen.
					logger.info(`Not hiding thread ${threadId} (bundle ${bundleId}): the client didn't say how far the user had seen.`);
					return Promise.resolve();
				}
				switch (hideUntil.type) {
					case 'timestamp':
						logger.info(`Hiding thread ${threadId} (bundle ${bundleId}) until timestamp ${hideUntil.value}.`);
						return hideUntils.hideUntilTimestamp(threadId, hideUntil.value, seenThrough);
					case 'when-i-have-time':
						logger.info(`Hiding thread ${threadId} (bundle ${bundleId}) until I have time.`);
						return hideUntils.hideUntilIHaveTime(threadId, seenThrough);
					default:
						return Promise.resolve();
				}
			}));
			notifyThreadsChanged?.('bundle-hidden');
			res.sendStatus(200);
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

	app.post('/api/bundles/:bundleId/label', async function(req: Request, res: Response) {
		const {bundleId} = req.params;
		try {
			const bundle = bundles.getBundle(bundleId);
			if (!bundle) {
				res.sendStatus(404);
				return;
			}
			const {labelId} = normalizeGmailMoveThreadDto(req.body);
			const {seenByThreadId} = normalizeBundleSeenMessageIdsDto(req.body);
			await removeBundleMembersFromInbox(res, bundle, `Labeling with label ${labelId}`, gmailModifyFor({kind: 'label', labelId}), seenByThreadId);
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

	app.post('/api/bundles/:bundleId/archive', async function(req: Request, res: Response) {
		const {bundleId} = req.params;
		try {
			const bundle = bundles.getBundle(bundleId);
			if (!bundle) {
				res.sendStatus(404);
				return;
			}
			const {seenByThreadId} = normalizeBundleSeenMessageIdsDto(req.body);
			await removeBundleMembersFromInbox(res, bundle, 'Archiving', gmailModifyFor({kind: 'archive'}), seenByThreadId);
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
}
