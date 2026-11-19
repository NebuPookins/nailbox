import util from 'util';

import {createLogger} from '../../../helpers/logger.js';

import {removeThreadFromBundle} from '../../../models/bundle.js';
import {Message} from '../../../models/message.js';
import {
	DEFAULT_FOLLOW_UP_BUSINESS_DAYS,
	emptyFollowUpState,
	followUpFactsOf,
	followUpStatus,
	isAwaitingReply,
	replyMessageIds,
	type FollowUpFacts,
	type FollowUpStatus,
} from '../domain/follow_up.js';
import type {FollowUpRepository} from '../repositories/follow_up_repository.js';
import {countWords, htmlToPlainText, readTimeSecondsFor, sanitizeEmailHtml} from './email_html.js';
import {verifySender} from './sender_verification.js';
import {
	isInInbox,
	isThreadId,
	normalizeThreadMessageDto,
	normalizeThreadSummaryDto,
	validateThreadPayload,
} from '../validation/contracts.js';
import type {PersistedMessage, PersistedThread, ThreadSummaryDto, ThreadMessageDto, ThreadSummaryFields} from '../types/thread.js';

const logger = createLogger({filename: 'src/server/services/thread_service.ts', level: 'info'});

// Without a follow-up repository nothing is tracked: no sent mail is that new.
const NOTHING_TRACKED = {read: () => emptyFollowUpState(Number.POSITIVE_INFINITY)};

/**
 * Whether a thread with this follow-up status shows in the list: an inbox
 * thread in its usual place unless "Not a real reply" hides it until the
 * reminder fires, and any raised thread in "Awaiting reply".
 */
function isListed(inInbox: boolean, followUp: FollowUpStatus): boolean {
	switch (followUp.kind) {
		case 'raised':
			return true;
		case 'waiting':
			return inInbox && !followUp.hiddenUntilRaised;
		case 'untracked':
			return inInbox;
	}
}

export function createThreadService(dependencies: {
	threadRepository?: any;
	MessageClass?: any;
	bundles?: any;
	followUps?: Pick<FollowUpRepository, 'read'>;
} = {}) {
	const {threadRepository: repository, MessageClass = Message, bundles, followUps = NOTHING_TRACKED} = dependencies;

	/** Whether the thread is waiting on a reply to my latest message, so must stay cached. */
	function isPayloadAwaitingReply(threadPayload: PersistedThread): boolean {
		const messages = threadPayload.messages.map((message) => new MessageClass(message));
		return isAwaitingReply(threadPayload.id, followUpFactsOf(messages), followUps.read());
	}

	function markRefreshed(lastRefresheds: any, threadId: string): void {
		lastRefresheds.markRefreshed(threadId).catch((saveError: any) => {
			logger.error(util.format('Failed to save last refreshed for %s: %s', threadId, util.inspect(saveError)));
		});
	}

	/**
	 * Caches a thread fetched from Gmail, or evicts it if it has left the
	 * inbox. Pass deletionCountAtFetch, read from the repository before the
	 * fetch, so a thread deleted meanwhile isn't brought back.
	 */
	async function saveThreadPayload({
		threadPayload,
		lastRefresheds,
		deletionCountAtFetch,
	}: {
		threadPayload: any;
		lastRefresheds: any;
		deletionCountAtFetch?: number;
	}): Promise<{status: number; changed?: boolean; body?: {humanErrorMessage: string}}> {
		try {
			validateThreadPayload(threadPayload);
		} catch (error) {
			const err = error as Error & {code?: string};
			if (err.code === 'INVALID_CONTRACT') {
				return {
					status: 400,
					body: {humanErrorMessage: err.message},
				};
			}
			throw error;
		}

		const threadId: string = threadPayload.id;
		if (!isThreadId(threadId)) {
			return {
				status: 400,
				body: {humanErrorMessage: 'invalid threadId'},
			};
		}

		const noMessageInInbox = !threadPayload.messages.some(isInInbox);
		if (noMessageInInbox && !isPayloadAwaitingReply(threadPayload)) {
			logger.info(`Evicting thread ${threadId} because no message in the thread is in the inbox and it isn't awaiting a reply.`);
			const outcome = await repository.evictThread(threadId, threadPayload.historyId);
			if ((outcome === 'deleted' || outcome === 'absent') && bundles) {
				await removeThreadFromBundle(bundles, threadId);
			}
			return {
				status: outcome === 'failed' ? 500 : 200,
				changed: outcome === 'deleted',
			};
		}

		// Gmail bumps a thread's historyId on every change, so a matching one
		// means the cached copy is current and needn't be re-read or rewritten.
		// Just a shortcut: saveThreadJson re-checks under the thread's lock.
		if (threadPayload.historyId && await repository.readHistoryId(threadId) === threadPayload.historyId) {
			markRefreshed(lastRefresheds, threadId);
			return {status: 200, changed: false};
		}

		const newThread: PersistedThread = {
			...threadPayload,
			messages: threadPayload.messages.map((messageData: PersistedMessage) => ({
				...messageData,
				calculatedTimeToReadSeconds: readTimeSecondsFor(countWords(plainTextOf(new MessageClass(messageData)))),
			})),
		};
		const didChange = await repository.saveThreadJson(threadId, newThread, {deletionCountAtFetch});
		markRefreshed(lastRefresheds, threadId);
		return {
			status: 200,
			changed: didChange,
		};
	}

	/**
	 * The listed threads: those in the inbox plus those raised by the
	 * follow-up reminder (see isListed), most relevant first.
	 */
	async function getMostRelevantThreads({
		hideUntils,
		limit = 100,
		followUpBusinessDays = DEFAULT_FOLLOW_UP_BUSINESS_DAYS,
		now = Date.now(),
	}: {
		hideUntils: any;
		limit?: number;
		followUpBusinessDays?: number;
		now?: number;
	}): Promise<ThreadSummaryDto[]> {
		const summaries: readonly ThreadSummaryFields[] = await repository.listThreadSummaries();
		const followUpState = followUps.read();
		const formattedThreads: ThreadSummaryDto[] = summaries.flatMap(({followUpFacts, ...fields}) => {
			try {
				const followUp = followUpStatus({
					threadId: fields.threadId,
					facts: followUpFacts,
					state: followUpState,
					businessDays: followUpBusinessDays,
					now,
				});
				if (!isListed(isInInbox(fields), followUp)) {
					return [];
				}
				const hideUntil = hideUntils.get({threadId: fields.threadId, lastUpdated: fields.lastUpdated});
				return [normalizeThreadSummaryDto({
					...fields,
					visibility: hideUntil.getVisibility(fields.lastUpdated, now),
					isWhenIHaveTime: hideUntil.isWhenIHaveTime(),
					awaitingReply: followUp.kind === 'raised',
				})];
			} catch (error) {
				logger.warn(`Couldn't summarise certain threads in getMostRelevantThreads. Ignoring and continuing. threadId=${fields.threadId} ${util.inspect(error)}`);
				return [];
			}
		}).filter((x) => x.visibility !== 'hidden');
		formattedThreads.sort(hideUntils.comparator());
		formattedThreads.length = Math.min(formattedThreads.length, limit);
		return formattedThreads;
	}

	/** What the cached thread says about my latest message in it; null if it isn't cached or I never wrote in it. */
	async function cachedFollowUpFacts(threadId: string): Promise<FollowUpFacts | null> {
		const fields: ThreadSummaryFields | undefined = await repository.readSummary(threadId);
		return fields?.followUpFacts ?? null;
	}

	/** Whether the cached thread is waiting on a reply to my latest message (raised or not yet). */
	async function isThreadAwaitingReply(threadId: string): Promise<boolean> {
		return isAwaitingReply(threadId, await cachedFollowUpFacts(threadId), followUps.read());
	}

	/** Ids of the cached threads the follow-up reminder has raised as of `now`. */
	async function listRaisedThreadIds({followUpBusinessDays = DEFAULT_FOLLOW_UP_BUSINESS_DAYS, now = Date.now()}: {
		followUpBusinessDays?: number;
		now?: number;
	} = {}): Promise<string[]> {
		const summaries: readonly ThreadSummaryFields[] = await repository.listThreadSummaries();
		const state = followUps.read();
		return summaries
			.filter(({threadId, followUpFacts}) => followUpStatus({threadId, facts: followUpFacts, state, businessDays: followUpBusinessDays, now}).kind === 'raised')
			.map(({threadId}) => threadId);
	}

	async function getThreadMessages(threadId: string): Promise<{thread: any; data: {messages: ThreadMessageDto[]; inInbox: boolean; replyMessageIds: string[]}}> {
		const thread = await repository.readThread(threadId);
		const messages = thread.messages();
		return {
			thread,
			data: {
				messages: messages.map(loadRelevantDataFromMessage),
				inInbox: thread.labelIds().includes('INBOX'),
				replyMessageIds: replyMessageIds(threadId, followUpFactsOf(messages), followUps.read()),
			},
		};
	}

	async function getThreadMessage(threadId: string, messageId: string): Promise<{status: number; thread: any; data?: ThreadMessageDto}> {
		const thread = await repository.readThread(threadId);
		const matchingMessage = thread.message(messageId);
		if (!matchingMessage) {
			return {status: 404, thread};
		}
		return {
			status: 200,
			thread,
			data: loadRelevantDataFromMessage(matchingMessage),
		};
	}

	return {
		cachedFollowUpFacts,
		getMostRelevantThreads,
		getThreadMessage,
		isThreadAwaitingReply,
		listRaisedThreadIds,
		getThreadMessages,
		loadRelevantDataFromMessage,
		saveThreadPayload,
	};
}

/** `htmlBody` saves re-deriving the message's best body when the caller already has it. */
function plainTextOf(objMessage: any, htmlBody?: string): string {
	return objMessage.plainTextAlternative() ?? htmlToPlainText(htmlBody ?? objMessage.bestBody());
}

/** The URL serving the inline attachment that a `cid:` reference in the given message points at. */
export function cidUrlFor(threadId: string, messageId: string, contentId: string): string {
	return `/api/threads/${threadId}/messages/${messageId}/cid/${encodeURIComponent(contentId)}`;
}

export function loadRelevantDataFromMessage(objMessage: any): ThreadMessageDto {
	const originalBody = objMessage.bestBody();
	const attachments = objMessage.getAttachments();
	const plainTextBody = plainTextOf(objMessage, originalBody);
	const wordCount = countWords(plainTextBody);
	const timeToReadSeconds = readTimeSecondsFor(wordCount);
	const html = sanitizeEmailHtml(originalBody, {
		cidUrl: (contentId) => cidUrlFor(objMessage.threadId(), objMessage.id(), contentId),
	});
	return normalizeThreadMessageDto({
		deleted: objMessage.labelIds().indexOf('TRASH') !== -1,
		messageId: objMessage.id(),
		from: [objMessage.sender()],
		senderVerification: verifySender(objMessage.headers(), objMessage.sender()?.email),
		to: objMessage.recipients(),
		date: objMessage.timestamp(),
		body: {
			original: originalBody,
			html,
			plainText: plainTextBody,
		},
		wordcount: wordCount,
		timeToReadSeconds: timeToReadSeconds,
		attachments: attachments,
	});
}
