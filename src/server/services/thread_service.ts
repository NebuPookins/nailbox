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
	isGmailId,
	normalizeThreadMessageDto,
	normalizeThreadSummaryFields,
	validateThreadPayload,
} from '../validation/contracts.js';
import type {ListedThreadMessageDto, PersistedThread, ThreadMessageDto} from '../types/thread.js';
import type {BundleDto} from '../../shared/types/bundle.js';
import type {ReadonlyGroupingRulesConfig} from '../../shared/types/grouping_rules.js';
import type {ThreadSummaryDto, ThreadSummaryFields} from '../../shared/types/thread.js';

const logger = createLogger({filename: 'src/server/services/thread_service.ts', level: 'info'});

// Without a follow-up repository nothing is tracked: no sent mail is that new.
const NOTHING_TRACKED = {read: () => emptyFollowUpState(Number.POSITIVE_INFINITY)};

/**
 * The version of how reading times are counted. Bump it when a change to
 * withReadTimes, plainTextOf, htmlToPlainText, countWords or readTimeSecondsFor
 * alters the result, so that the cached threads' stored times are recalculated.
 */
export const READ_TIME_VERSION = 1;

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

	/** The thread with each message's reading time (re)computed. Keeps key order, which readHistoryId relies on. */
	function withReadTimes(thread: PersistedThread): PersistedThread {
		return {
			...thread,
			messages: thread.messages.map((messageData) => ({
				...messageData,
				calculatedTimeToReadSeconds: readTimeSecondsFor(countWords(plainTextOf(new MessageClass(messageData)))),
			})),
		};
	}

	/** Brings the cached thread's stored reading times up to date. Resolves to whether any changed. */
	async function recalculateReadTimes(threadId: string): Promise<boolean> {
		return repository.updateThreadJson(threadId, withReadTimes);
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
		if (!isGmailId(threadId)) {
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

		const didChange = await repository.saveThreadJson(threadId, withReadTimes(threadPayload), {deletionCountAtFetch});
		markRefreshed(lastRefresheds, threadId);
		return {
			status: 200,
			changed: didChange,
		};
	}

	/**
	 * The raw facts that the thread list is derived from (see mailboxView), for
	 * every cached thread. A thread that can't be processed is logged and left
	 * out.
	 */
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
		const summaries: readonly ThreadSummaryFields[] = await repository.listThreadSummaries();
		const followUpState = followUps.read();
		const entries = summaries.flatMap((summary): Array<{thread: MailboxThread; hideUntil: HideUntil}> => {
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
		// Which threads are listed doesn't depend on bundles or grouping rules.
		const mailbox = await getMailbox({hideUntils, followUpBusinessDays, bundles: [], groupingRules: {rules: []}});
		const threads = listedThreads(mailbox.threads, hideUntilLookup(mailbox.hideUntils), now);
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

	async function getThreadMessages(threadId: string): Promise<{thread: any; data: {messages: ListedThreadMessageDto[]; inInbox: boolean; replyMessageIds: string[]}}> {
		const thread = await repository.readThread(threadId);
		const messages = thread.messages();
		return {
			thread,
			data: {
				messages: messages.map((message: unknown) => withoutOriginalBody(loadRelevantDataFromMessage(message))),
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
		recalculateReadTimes,
		saveThreadPayload,
	};
}

function withoutOriginalBody({body: {html, plainText}, ...message}: ThreadMessageDto): ListedThreadMessageDto {
	return {...message, body: {html, plainText}};
}

/**
 * How many times more words the HTML must have than the text/plain alternative
 * for the latter to count as a stub. Well above 1, as HTML normally has some
 * words that a faithful alternative lacks (image captions, footers).
 */
const STUB_WORD_RATIO = 3;

/**
 * The message as plain text: the sender's own text/plain alternative, unless
 * that is only a stub (e.g. Substack's "View this post on the web at …"), in
 * which case the text comes from the HTML. Quotes don't count towards that, as
 * a reply's alternative may just leave out the conversation the HTML quotes.
 * `htmlBody` saves re-deriving the message's best body when the caller already has it.
 */
function plainTextOf(objMessage: any, htmlBody?: string): string {
	const alternative: string | null = objMessage.plainTextAlternative();
	if (alternative === null) {
		return htmlToPlainText(htmlBody ?? objMessage.bestBody());
	}
	const html: string = objMessage.htmlAlternative() ?? '';
	const ownHtmlWords = countWords(htmlToPlainText(html, {withoutQuotes: true}));
	const isStub = ownHtmlWords > STUB_WORD_RATIO * countWords(alternative);
	return isStub ? htmlToPlainText(html) : alternative;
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
