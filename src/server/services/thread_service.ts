import util from 'util';

import {createLogger} from '../../../helpers/logger.js';

import {removeThreadFromBundle} from '../../../models/bundle.js';
import {Message} from '../../../models/message.js';
import {
	DEFAULT_FOLLOW_UP_BUSINESS_DAYS,
	emptyFollowUpState,
	followUpFactsOf,
	followUpOf,
	followUpStatus,
	isAwaitingReply,
	replyMessageIds,
	type FollowUpFacts,
} from '../../shared/follow_up.js';
import type {HideUntil, ThreadKey} from '../../shared/hide_until.js';
import {isInInbox} from '../../shared/labels.js';
import {hideUntilLookup, listedThreads, type Mailbox, type MailboxThread} from '../../shared/mailbox.js';
import type {FollowUpRepository} from '../repositories/follow_up_repository.js';
import {countWords, htmlToPlainText, readTimeSecondsFor, sanitizeEmailHtml} from './email_html.js';
import {verifySender} from './sender_verification.js';
import {
	isThreadId,
	normalizeThreadMessageDto,
	normalizeThreadSummaryFields,
	validateThreadPayload,
} from '../validation/contracts.js';
import type {PersistedMessage, PersistedThread, ThreadMessageDto} from '../types/thread.js';
import type {BundleDto} from '../../shared/types/bundle.js';
import type {ReadonlyGroupingRulesConfig} from '../../shared/types/grouping_rules.js';
import type {ThreadSummaryDto, ThreadSummaryFields} from '../../shared/types/thread.js';

const logger = createLogger({filename: 'src/server/services/thread_service.ts', level: 'info'});

// Without a follow-up repository nothing is tracked: no sent mail is that new.
const NOTHING_TRACKED = {read: () => emptyFollowUpState(Number.POSITIVE_INFINITY)};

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
	 * Every cached thread as a mailbox holds it, with its hide-until. A thread
	 * that can't be processed is logged and left out.
	 */
	async function readMailboxThreads({hideUntils, followUpBusinessDays}: {
		hideUntils: {get(thread: ThreadKey): HideUntil};
		followUpBusinessDays: number;
	}): Promise<Array<{thread: MailboxThread; hideUntil: HideUntil}>> {
		const summaries: readonly ThreadSummaryFields[] = await repository.listThreadSummaries();
		const followUpState = followUps.read();
		return summaries.flatMap((summary) => {
			const {threadId, lastUpdated, lastReceived} = summary;
			try {
				const followUp = followUpOf({threadId, facts: summary.followUpFacts, state: followUpState, businessDays: followUpBusinessDays});
				return [{
					thread: {...normalizeThreadSummaryFields(summary), followUp},
					hideUntil: hideUntils.get({threadId, lastUpdated, lastReceived}),
				}];
			} catch (error) {
				logger.warn(`Couldn't add a thread to the mailbox. Skipping it and continuing. threadId=${threadId} followUpBusinessDays=${followUpBusinessDays} ${util.inspect(error)}`);
				return [];
			}
		});
	}

	/** The raw facts that the thread list is derived from (see mailboxView), for every cached thread. */
	async function getMailbox({
		hideUntils,
		bundles: bundleList,
		groupingRules,
		followUpBusinessDays = DEFAULT_FOLLOW_UP_BUSINESS_DAYS,
	}: {
		hideUntils: {get(thread: ThreadKey): HideUntil};
		bundles: readonly BundleDto[];
		groupingRules: ReadonlyGroupingRulesConfig;
		followUpBusinessDays?: number;
	}): Promise<Mailbox> {
		const entries = await readMailboxThreads({hideUntils, followUpBusinessDays});
		return {
			threads: entries.map(({thread}) => thread),
			hideUntils: Object.fromEntries(entries.flatMap(({thread, hideUntil}) => (
				hideUntil.type === 'none' ? [] : [[thread.threadId, hideUntil] as const]
			))),
			bundles: bundleList,
			groupingRules,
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
		const entries = await readMailboxThreads({hideUntils, followUpBusinessDays});
		const hideUntilFor = hideUntilLookup(Object.fromEntries(entries.map(({thread, hideUntil}) => [thread.threadId, hideUntil])));
		const threads = listedThreads(entries.map(({thread}) => thread), hideUntilFor, now);
		return threads.toSorted(hideUntils.comparator(now)).slice(0, limit);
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
		getMailbox,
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
