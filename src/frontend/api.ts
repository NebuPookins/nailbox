import type { Mailbox } from '../shared/mailbox.js';
import type { GroupingRulesConfig } from '../shared/types/grouping_rules.js';
import type { SeenThread } from './seen_thread.js';
import { NOTHING_CHANGED_OFFLINE, OfflineError, type Connection } from './connection.js';
import { z } from 'zod';
import { ACCOUNT_HEADER } from '../shared/account_header.js';
import { RENDER_MODES, type RenderMode } from '../server/types/config.js';

interface ApiError extends Error {
	code?: string;
	status: number;
	responseBody: unknown;
}

interface RequestOptions {
	method?: string;
	accept?: string;
	body?: string;
	headers?: Record<string, string>;
	signal?: AbortSignal;
	cache?: RequestCache;
	/** Called when the response headers, and each chunk of the body, arrive. */
	onProgress?: () => void;
	/** Gives up, as unreachable, if the answer takes longer. For actions, only those that are safe to repeat. */
	timeLimitMs?: number;
}

/** Where requests report whether Nailbox answered, and learn whether to bother. */
export type ApiConnection = Pick<Connection, 'isOffline' | 'report'>;

export const AUTH_STATUS_TIME_LIMIT_MS = 8_000;
export const ACTION_TIME_LIMIT_MS = 60_000;

/** Statuses a proxy answers with when it can't reach the server behind it. */
const GATEWAY_STATUSES: readonly number[] = [502, 503, 504];

/** Whether the request failed for lack of an answer from Nailbox. */
export function isUnreachable(error: Error): boolean {
	return error instanceof OfflineError || 'unreachable' in error;
}

function asUnreachable(error: Error): Error {
	return Object.assign(error, { unreachable: true });
}

/** Nailbox uses those statuses too, with an error of its own in the body. */
function isFromNailbox(responseBody: JsonValue): boolean {
	return responseBody !== null && typeof responseBody === 'object' && !Array.isArray(responseBody)
		&& ('code' in responseBody || 'humanErrorMessage' in responseBody);
}

export const hideUntilValueSchema = z.discriminatedUnion('type', [
	/** value is a Unix timestamp in milliseconds. */
	z.object({type: z.literal('timestamp'), value: z.number()}),
	z.object({type: z.literal('when-i-have-time')}),
]);

export type HideUntilValue = z.infer<typeof hideUntilValueSchema>;

export interface Rfc2822Payload {
	myEmail: string;
	threadId: string;
	body?: string;
	inReplyTo?: string | null;
}

export interface LabelResponse {
	/** Gmail label ID. System labels use ALL_CAPS (e.g. 'INBOX'); user labels use 'Label_XXXXXXX'. */
	id: string;
	/** Human-readable display name shown in the Gmail sidebar. */
	name?: string;
	/** 'system' for built-in Gmail labels (INBOX, SENT, etc.); 'user' for user-created labels. */
	type?: 'system' | 'user';
	/** Controls sidebar visibility: show always, show only when unread, or hide. */
	labelListVisibility?: 'labelShow' | 'labelShowIfUnread' | 'labelHide';
}

export type JsonValue = string | number | boolean | null | { [key: string]: JsonValue } | JsonValue[];

export type Result<T> = { ok: true; value: T } | { ok: false; error: Error };

/** The body as text, read a chunk at a time so that onProgress hears of each. */
async function readTextInChunks(response: Response, onProgress: () => void): Promise<string> {
	if (response.body === null) {
		return '';
	}
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	async function readRest(text: string): Promise<string> {
		const { done, value } = await reader.read();
		if (done) {
			return text + decoder.decode();
		}
		onProgress();
		return readRest(text + decoder.decode(value, { stream: true }));
	}
	return readRest('');
}

async function readResponseBody(response: Response, onProgress: (() => void) | undefined): Promise<Result<JsonValue>> {
	const contentType = response.headers.get('content-type') || '';
	const isJson = contentType.includes('application/json');
	try {
		if (onProgress === undefined) {
			return { ok: true, value: isJson ? await response.json() : await response.text() };
		}
		const text = await readTextInChunks(response, onProgress);
		return { ok: true, value: isJson ? JSON.parse(text) : text };
	} catch (error) {
		console.error('Failed to read a response body', { url: response.url, status: response.status, contentType }, error);
		return { ok: false, error: error instanceof Error ? error : new Error(String(error)) };
	}
}

function buildApiError(response: Response, responseBody: unknown): ApiError {
	const body = responseBody as Record<string, unknown>;
	const humanErrorMessage = responseBody && typeof responseBody === 'object'
		? body.humanErrorMessage
		: null;
	const responseMessage = responseBody && typeof responseBody === 'object'
		? body.message
		: null;
	const textBody = typeof responseBody === 'string' ? responseBody : null;
	const error = new Error(
		(humanErrorMessage as string | null) ||
		(responseMessage as string | null) ||
		textBody ||
		response.statusText ||
		`Request failed with status ${response.status}`
	) as ApiError;
	if (responseBody && typeof responseBody === 'object' && typeof body.code === 'string') {
		error.code = body.code;
	}
	error.status = response.status;
	error.responseBody = responseBody;
	return error;
}

const personSchema = z.object({
	name: z.string(),
	email: z.string().optional(),
});

const groupingRulesConfigSchema = z.object({
	rules: z.array(z.object({
		name: z.string(),
		priority: z.number(),
		sortType: z.enum(['mostRecent', 'shortest']),
		conditions: z.array(z.object({
			type: z.enum(['sender_name', 'sender_email', 'subject']),
			value: z.string(),
		})),
	})),
});

const followUpSchema = z.discriminatedUnion('kind', [
	z.object({kind: z.literal('untracked')}),
	z.object({kind: z.literal('replied'), raiseAt: z.number(), hiddenUntilRaisedIfNotReal: z.boolean()}),
	z.object({kind: z.literal('waiting'), raiseAt: z.number(), hiddenUntilRaised: z.boolean()}),
]);

export const setHideUntilSchema = z.discriminatedUnion('type', [
	z.object({type: z.literal('timestamp'), value: z.union([z.string(), z.number()]), hiddenOn: z.number(), seenThrough: z.number().optional()}),
	z.object({type: z.literal('when-i-have-time'), hiddenOn: z.number(), seenThrough: z.number().optional()}),
]);

export const mailboxThreadSchema = z.object({
	threadId: z.string(),
	senders: z.array(personSchema),
	receivers: z.array(personSchema),
	lastUpdated: z.number(),
	lastReceived: z.number().nullable(),
	subject: z.string(),
	snippet: z.string().nullable(),
	messageIds: z.array(z.string()),
	labelIds: z.array(z.string()),
	totalTimeToReadSeconds: z.number(),
	recentMessageReadTimeSeconds: z.number(),
	followUp: followUpSchema,
});

export const mailboxSchema: z.ZodType<Mailbox> = z.object({
	threads: z.array(mailboxThreadSchema),
	hideUntils: z.record(z.string(), setHideUntilSchema),
	bundles: z.array(z.object({
		bundleId: z.string(),
		threadIds: z.array(z.string()),
		createdAt: z.number(),
	})),
	groupingRules: groupingRulesConfigSchema,
});

export const trustedImageSendersSchema = z.array(z.string());

export const senderRenderModesSchema = z.record(z.string(), z.enum(RENDER_MODES));

const createBundleResponseSchema = z.object({
	bundleId: z.string().optional(),
});

const rfc2822ResponseSchema = z.string();

const attachmentResponseSchema = z.object({
	data: z.string(),
});

const authStatusResponseSchema = z.object({
	configured: z.boolean().optional(),
	connected: z.boolean().optional(),
	/** Not connected because Google ended the sign-in; emailAddress says whose it was. */
	signInExpired: z.boolean().optional(),
	emailAddress: z.string().nullable().optional(),
	scopes: z.array(z.string()).optional(),
});

const labelResponseSchema = z.object({
	id: z.string(),
	name: z.string().optional(),
	type: z.enum(['system', 'user']).optional(),
	labelListVisibility: z.enum(['labelShow', 'labelShowIfUnread', 'labelHide']).optional(),
});

export const labelsResponseSchema = z.array(labelResponseSchema);

const sendMessageResponseSchema = z.object({
	id: z.string().optional(),
});

const syncThreadsResponseSchema = z.object({
	syncedThreadCount: z.number().optional(),
	results: z.array(z.object({
		status: z.number(),
		threadId: z.string(),
	})).optional(),
});

const emailSummarySchema = z.object({
	messageId: z.string(),
	summary: z.string(),
	createdAt: z.string(),
	model: z.string(),
});

const threadMessageSchema = z.object({
	deleted: z.boolean(),
	messageId: z.string(),
	from: z.array(personSchema.nullable()),
	senderVerification: z.enum(['verified', 'unverified']),
	to: z.array(personSchema),
	date: z.number(),
	body: z.object({
		html: z.string(),
		plainText: z.string(),
	}),
	wordcount: z.number(),
	timeToReadSeconds: z.number(),
	attachments: z.array(z.object({
		filename: z.string(),
		size: z.number(),
		attachmentId: z.string(),
	})),
	summary: emailSummarySchema.optional(),
});

export const threadDataResponseSchema = z.object({
	messages: z.array(threadMessageSchema),
	inInbox: z.boolean(),
	/** Replies to my latest message that "Not a real reply" would make stop counting. */
	replyMessageIds: z.array(z.string()),
});

const notARealReplyResponseSchema = z.object({
	messageIds: z.array(z.string()),
});

/** Which members of a bundle left the inbox, were kept as unseen, or failed. */
export const bundleRemovalResponseSchema = z.object({
	threadIds: z.array(z.string()),
	skippedThreadIds: z.array(z.string()),
	failedThreadIds: z.array(z.string()),
	/** Those of the failed that may succeed later. */
	retryableThreadIds: z.array(z.string()).default([]),
	/** Those of threadIds that had left the inbox before the request. */
	alreadyOutThreadIds: z.array(z.string()).default([]),
});

/** What a move did that its undo must reverse. */
const moveThreadResponseSchema = z.object({
	addedLabelIds: z.array(z.string()),
});

export type TrustedImageSendersResponse = z.infer<typeof trustedImageSendersSchema>;
export type SenderRenderModesResponse = z.infer<typeof senderRenderModesSchema>;
type CreateBundleResponse = z.infer<typeof createBundleResponseSchema>;
type Rfc2822Response = z.infer<typeof rfc2822ResponseSchema>;
type AttachmentResponse = z.infer<typeof attachmentResponseSchema>;
type AuthStatusResponse = z.infer<typeof authStatusResponseSchema>;
export type LabelsResponse = z.infer<typeof labelsResponseSchema>;
type SendMessageResponse = z.infer<typeof sendMessageResponseSchema>;
type SyncThreadsResponse = z.infer<typeof syncThreadsResponseSchema>;
export type NotARealReplyResponse = z.infer<typeof notARealReplyResponseSchema>;
export type BundleRemovalResponse = z.infer<typeof bundleRemovalResponseSchema>;
export type MoveThreadResponse = z.infer<typeof moveThreadResponseSchema>;
export type ThreadDataResponse = z.infer<typeof threadDataResponseSchema>;
export type EmailSummaryResponse = NonNullable<z.infer<typeof threadMessageSchema>['summary']>;

/**
 * Every request goes through here, which is also the last guard against
 * sending an action while offline.
 */
async function requestVia(connection: ApiConnection, url: string, options: RequestOptions = {}): Promise<Result<JsonValue>> {
	const { accept, onProgress, timeLimitMs, ...fetchOptions } = options;
	const method = fetchOptions.method ?? 'GET';
	if (method !== 'GET' && connection.isOffline()) {
		console.warn('Not sending a request while offline', { url, method });
		return { ok: false, error: new OfflineError(NOTHING_CHANGED_OFFLINE) };
	}
	const headers: Record<string, string> = {
		...fetchOptions.headers,
	};
	if (accept) {
		headers.Accept = accept;
	}
	if (fetchOptions.body && !headers['Content-Type']) {
		headers['Content-Type'] = 'application/json';
	}
	const timeLimit = timeLimitMs === undefined ? null : new AbortController();
	const timer = timeLimitMs === undefined ? undefined : setTimeout(() => {
		timeLimit?.abort(new Error(`No answer from Nailbox within ${timeLimitMs / 1000} s`));
	}, timeLimitMs);
	const signal = timeLimit?.signal ?? fetchOptions.signal;

	/** An aborted request says nothing, unless it was the time limit that aborted it. */
	function failedToArrive(error: unknown): Result<never> {
		console.error('Request failed before a response arrived', { url, method }, error);
		const failure = error instanceof Error ? error : new Error(String(error));
		if (fetchOptions.signal?.aborted) {
			return { ok: false, error: failure };
		}
		connection.report('unreachable');
		return { ok: false, error: asUnreachable(failure) };
	}

	try {
		// fetch rejects on network failure; return that as a failed Result so
		// callers relying on the Result contract always see the error.
		let response: Response;
		try {
			response = await fetch(url, {
				...fetchOptions,
				headers,
				...(signal ? { signal } : {}),
			});
		} catch (error) {
			return failedToArrive(error);
		}
		onProgress?.();
		const isGatewayStatus = GATEWAY_STATUSES.includes(response.status);
		if (!isGatewayStatus) {
			connection.report('reachable');
		}
		if (response.status === 204) {
			return { ok: true, value: null };
		}
		const bodyResult = await readResponseBody(response, onProgress);
		if (!bodyResult.ok) {
			// A body that doesn't parse did arrive; anything else is the connection breaking.
			return bodyResult.error instanceof SyntaxError && !isGatewayStatus
				? { ok: false, error: bodyResult.error }
				: failedToArrive(bodyResult.error);
		}
		const responseBody: JsonValue = bodyResult.value;
		const isAnswer = !isGatewayStatus || isFromNailbox(responseBody);
		if (isGatewayStatus) {
			connection.report(isAnswer ? 'reachable' : 'unreachable');
		}
		if (!response.ok) {
			const error = buildApiError(response, responseBody);
			return { ok: false, error: isAnswer ? error : asUnreachable(error) };
		}
		return { ok: true, value: responseBody };
	} finally {
		clearTimeout(timer);
	}
}

type Request = (url: string, options?: RequestOptions) => Promise<Result<JsonValue>>;

type SeenMessageIds = SeenThread['messageIds'];
type SeenMessageIdsByThreadId = Readonly<Record<string, SeenMessageIds>>;

/** A request that takes a bundle's members out of the inbox. */
async function removeBundleFromInbox(act: Request, url: string, body: object): Promise<Result<BundleRemovalResponse>> {
	const result = await act(url, {body: JSON.stringify(body), method: 'POST'});
	if (!result.ok) return result;
	const parseResult = bundleRemovalResponseSchema.safeParse(result.value);
	if (!parseResult.success) {
		console.error('The server sent an unexpected response', { url, response: result.value }, parseResult.error);
		return { ok: false, error: new Error(parseResult.error.message) };
	}
	return { ok: true, value: parseResult.data };
}

/** account is whom the triage actions are meant for, so that the server can refuse them if it holds another's. */
export function createAppApi(connection: ApiConnection, account: string | null = null) {
	const request: Request = (url, options) => requestVia(connection, url, options);
	const accountHeaders: Record<string, string> = account === null ? {} : {[ACCOUNT_HEADER]: encodeURIComponent(account)};
	/** For the triage actions, which the server lets be sent again. */
	const act: Request = (url, options) => request(url, {...options, headers: accountHeaders, timeLimitMs: ACTION_TIME_LIMIT_MS});
	return {
		addLabelToBundle(bundleId: string, labelId: string, seenMessageIdsByThreadId: SeenMessageIdsByThreadId): Promise<Result<BundleRemovalResponse>> {
			return removeBundleFromInbox(act, `/api/bundles/${bundleId}/label`, {labelId, seenMessageIdsByThreadId});
		},
		archiveBundle(bundleId: string, seenMessageIdsByThreadId: SeenMessageIdsByThreadId): Promise<Result<BundleRemovalResponse>> {
			return removeBundleFromInbox(act, `/api/bundles/${bundleId}/archive`, {seenMessageIdsByThreadId});
		},
		/** Fails if the thread has a message that isn't in seenMessageIds, as do deleteThread, markThreadAsSpam and moveThreadToLabel. */
		archiveThread(threadId: string, seenMessageIds: SeenMessageIds): Promise<Result<JsonValue>> {
			return act(`/api/threads/${threadId}/archive`, {
				body: JSON.stringify({seenMessageIds}),
				method: 'POST',
			});
		},
		/** Repeating it with the same id and threads doesn't create a second bundle. */
		createBundle(bundleId: string, threadIds: readonly string[]): Promise<Result<CreateBundleResponse>> {
			return act('/api/bundles', {
				body: JSON.stringify({bundleId, threadIds}),
				method: 'POST',
			}).then(result => {
				if (!result.ok) return result;
				const parseResult = createBundleResponseSchema.safeParse(result.value);
				if (parseResult.success) {
					return { ok: true, value: parseResult.data };
				} else {
					return { ok: false, error: new Error(parseResult.error.message) };
				}
			});
		},
		deleteBundle(bundleId: string): Promise<Result<JsonValue>> {
			return act(`/api/bundles/${bundleId}`, {
				method: 'DELETE',
			});
		},
		updateBundle(bundleId: string, threadIds: string[], mergeBundleIds?: string[]): Promise<Result<JsonValue>> {
			const payload: {threadIds: string[]; mergeBundleIds?: string[]} = {threadIds};
			if (mergeBundleIds && mergeBundleIds.length > 0) {
				payload.mergeBundleIds = mergeBundleIds;
			}
			return act(`/api/bundles/${bundleId}`, {
				body: JSON.stringify(payload),
				method: 'PUT',
			});
		},
		/** seenThroughByThreadId holds each member's lastUpdated as the user saw it. */
		hideBundle(bundleId: string, hideUntil: HideUntilValue, seenThroughByThreadId: Readonly<Record<string, number>>): Promise<Result<JsonValue>> {
			return act(`/api/bundles/${bundleId}/hideUntil`, {
				body: JSON.stringify({...hideUntil, seenThroughByThreadId}),
				method: 'PUT',
			});
		},
		buildRfc2822(payload: Rfc2822Payload): Promise<Result<Rfc2822Response>> {
			return request('/api/rfc2822', {
				accept: 'text/plain',
				body: JSON.stringify(payload),
				method: 'POST',
			}).then(result => {
				if (!result.ok) return result;
				const parseResult = rfc2822ResponseSchema.safeParse(result.value);
				if (parseResult.success) {
					return { ok: true, value: parseResult.data };
				} else {
					return { ok: false, error: new Error(parseResult.error.message) };
				}
			});
		},
		deleteThread(threadId: string, seenMessageIds: SeenMessageIds): Promise<Result<JsonValue>> {
			return act(`/api/threads/${threadId}/trash`, {
				body: JSON.stringify({seenMessageIds}),
				method: 'POST',
			});
		},
		disconnectGmail(): Promise<Result<JsonValue>> { //TODO: Why do we even have this API?
			return request('/auth/google/disconnect', {
				method: 'POST',
			});
		},
		getAttachment(messageId: string, attachmentId: string): Promise<Result<AttachmentResponse>> {
			return request(`/api/threads/messages/${messageId}/attachments/${attachmentId}`, {
				method: 'GET',
			}).then(result => {
				if (!result.ok) return result;
				const parseResult = attachmentResponseSchema.safeParse(result.value);
				if (parseResult.success) {
					return { ok: true, value: parseResult.data };
				} else {
					return { ok: false, error: new Error(parseResult.error.message) };
				}
			});
		},
		getThreadData(threadId: string, options: Pick<RequestOptions, 'signal' | 'cache' | 'onProgress'> = {}): Promise<Result<ThreadDataResponse>> {
			return request(`/api/threads/${threadId}/messages`, {
				...options,
				method: 'GET',
			}).then(result => {
				if (!result.ok) return result;
				const parseResult = threadDataResponseSchema.safeParse(result.value);
				if (parseResult.success) {
					return { ok: true, value: parseResult.data };
				} else {
					return { ok: false, error: new Error(parseResult.error.message) };
				}
			});
		},
		summarizeMessage(threadId: string, messageId: string): Promise<Result<EmailSummaryResponse>> {
			return request(`/api/threads/${threadId}/messages/${messageId}/summary`, {
				method: 'POST',
			}).then(result => {
				if (!result.ok) return result;
				const parseResult = emailSummarySchema.safeParse(result.value);
				return parseResult.success
					? {ok: true, value: parseResult.data}
					: {ok: false, error: new Error(parseResult.error.message)};
			});
		},
		/** seenThrough is the thread's lastUpdated as the user saw it. */
		hideThread(threadId: string, hideUntil: HideUntilValue, seenThrough: number): Promise<Result<JsonValue>> {
			return act(`/api/threads/${threadId}/hideUntil`, {
				body: JSON.stringify({...hideUntil, seenThrough}),
				method: 'PUT',
			});
		},
		/** Also what probes whether Nailbox can be reached, hence the time limit. */
		loadAuthStatus(): Promise<Result<AuthStatusResponse>> {
			return request('/api/auth/status', {
				method: 'GET',
				timeLimitMs: AUTH_STATUS_TIME_LIMIT_MS,
			}).then(result => {
				if (!result.ok) return result;
				const parseResult = authStatusResponseSchema.safeParse(result.value);
				if (parseResult.success) {
					return { ok: true, value: parseResult.data };
				} else {
					return { ok: false, error: new Error(parseResult.error.message) };
				}
			});
		},
		/** The facts the thread list is derived from; see Mailbox. */
		loadMailbox(options: Pick<RequestOptions, 'signal' | 'onProgress'> = {}): Promise<Result<Mailbox>> {
			return request('/api/mailbox', {
				...options,
				method: 'GET',
			}).then(result => {
				if (!result.ok) return result;
				const parseResult = mailboxSchema.safeParse(result.value);
				if (parseResult.success) {
					return { ok: true, value: parseResult.data };
				} else {
					console.error('GET /api/mailbox sent an unexpected response', parseResult.error);
					return { ok: false, error: new Error(parseResult.error.message) };
				}
			});
		},
		loadSenderRenderModes(): Promise<Result<SenderRenderModesResponse>> {
			return request('/api/sender-render-modes', {
				method: 'GET',
			}).then(result => {
				if (!result.ok) return result;
				const parseResult = senderRenderModesSchema.safeParse(result.value);
				if (parseResult.success) {
					return { ok: true, value: parseResult.data };
				} else {
					return { ok: false, error: new Error(parseResult.error.message) };
				}
			});
		},
		saveSenderRenderMode(senderEmail: string, mode: RenderMode): Promise<Result<JsonValue>> {
			return request('/api/sender-render-modes', {
				body: JSON.stringify({senderEmail, mode}),
				method: 'PUT',
			});
		},
		loadTrustedImageSenders(): Promise<Result<TrustedImageSendersResponse>> {
			return request('/api/trusted-image-senders', {
				method: 'GET',
			}).then(result => {
				if (!result.ok) return result;
				const parseResult = trustedImageSendersSchema.safeParse(result.value);
				if (parseResult.success) {
					return { ok: true, value: parseResult.data };
				} else {
					return { ok: false, error: new Error(parseResult.error.message) };
				}
			});
		},
		saveTrustedImageSender(senderEmail: string): Promise<Result<JsonValue>> {
			return request('/api/trusted-image-senders', {
				body: JSON.stringify({senderEmail}),
				method: 'PUT',
			});
		},
		loadLabels(): Promise<Result<LabelsResponse>> {
			return request('/api/threads/labels', {
				method: 'GET',
			}).then(result => {
				if (!result.ok) return result;
				const parseResult = labelsResponseSchema.safeParse(result.value);
				if (parseResult.success) {
					return { ok: true, value: parseResult.data };
				} else {
					return { ok: false, error: new Error(parseResult.error.message) };
				}
			});
		},
		markThreadAsSpam(threadId: string, seenMessageIds: SeenMessageIds): Promise<Result<JsonValue>> {
			return act(`/api/threads/${threadId}/spam`, {
				body: JSON.stringify({seenMessageIds}),
				method: 'POST',
			});
		},
		/** Stars the latest of the messages the user had seen. */
		starThread(threadId: string, seenMessageIds: SeenMessageIds): Promise<Result<JsonValue>> {
			return act(`/api/threads/${threadId}/star`, {
				body: JSON.stringify({seenMessageIds}),
				method: 'POST',
			});
		},
		unstarThread(threadId: string): Promise<Result<JsonValue>> {
			return act(`/api/threads/${threadId}/unstar`, {
				method: 'POST',
			});
		},
		untrashThread(threadId: string): Promise<Result<JsonValue>> {
			return act(`/api/threads/${threadId}/untrash`, {
				method: 'POST',
			});
		},
		unarchiveThread(threadId: string): Promise<Result<JsonValue>> {
			return act(`/api/threads/${threadId}/unarchive`, {
				method: 'POST',
			});
		},
		unspamThread(threadId: string): Promise<Result<JsonValue>> {
			return act(`/api/threads/${threadId}/unspam`, {
				method: 'POST',
			});
		},
		/** Resolves to what the move did, for unmoveThread to undo it. */
		moveThreadToLabel(threadId: string, labelId: string, seenMessageIds: SeenMessageIds, sawLabel?: boolean): Promise<Result<MoveThreadResponse>> {
			return act(`/api/threads/${threadId}/move`, {
				body: JSON.stringify({labelId, seenMessageIds, sawLabel}),
				method: 'POST',
			}).then(result => {
				if (!result.ok) return result;
				const parseResult = moveThreadResponseSchema.safeParse(result.value);
				return parseResult.success
					? {ok: true, value: parseResult.data}
					: {ok: false, error: new Error(parseResult.error.message)};
			});
		},
		/** Puts a moved thread back in the inbox and removes the labels the move added. */
		unmoveThread(threadId: string, move: MoveThreadResponse): Promise<Result<JsonValue>> {
			return act(`/api/threads/${threadId}/unmove`, {
				body: JSON.stringify(move),
				method: 'POST',
			});
		},
		/** Stops the follow-up reminder for my latest message in the thread. */
		markNoReplyNeeded(threadId: string, seenMessageIds: SeenMessageIds): Promise<Result<JsonValue>> {
			return act(`/api/threads/${threadId}/no-reply-needed`, {
				body: JSON.stringify({seenMessageIds}),
				method: 'POST',
			});
		},
		unmarkNoReplyNeeded(threadId: string): Promise<Result<JsonValue>> {
			return act(`/api/threads/${threadId}/no-reply-needed/undo`, {
				method: 'POST',
			});
		},
		/** Makes these replies to my latest message stop counting; resolves to the ids of the messages ignored. */
		markNotARealReply(threadId: string, messageIds: readonly string[]): Promise<Result<NotARealReplyResponse>> {
			return act(`/api/threads/${threadId}/not-a-real-reply`, {
				body: JSON.stringify({messageIds}),
				method: 'POST',
			}).then(result => {
				if (!result.ok) return result;
				const parseResult = notARealReplyResponseSchema.safeParse(result.value);
				return parseResult.success
					? {ok: true, value: parseResult.data}
					: {ok: false, error: new Error(parseResult.error.message)};
			});
		},
		unmarkNotARealReply(threadId: string, messageIds: string[]): Promise<Result<JsonValue>> {
			return act(`/api/threads/${threadId}/not-a-real-reply/undo`, {
				body: JSON.stringify({messageIds}),
				method: 'POST',
			});
		},
		refreshThread(threadId: string): Promise<Result<JsonValue>> {
			return request(`/api/threads/${threadId}/refresh`, {
				method: 'POST',
			});
		},
		sendMessage(payload: {threadId: string; raw: string}): Promise<Result<SendMessageResponse>> {
			return request('/api/threads/messages/send', {
				body: JSON.stringify(payload),
				method: 'POST',
			}).then(result => {
				if (!result.ok) return result;
				const parseResult = sendMessageResponseSchema.safeParse(result.value);
				if (parseResult.success) {
					return { ok: true, value: parseResult.data };
				} else {
					return { ok: false, error: new Error(parseResult.error.message) };
				}
			});
		},
		syncThreadsFromGoogle(): Promise<Result<SyncThreadsResponse>> {
			return request('/api/threads/sync', {
				method: 'POST',
			}).then(result => {
				if (!result.ok) return result;
				const parseResult = syncThreadsResponseSchema.safeParse(result.value);
				if (parseResult.success) {
					return { ok: true, value: parseResult.data };
				} else {
					return { ok: false, error: new Error(parseResult.error.message) };
				}
			});
		},
	};
}

export type AppApi = ReturnType<typeof createAppApi>;

/**
 * Creates an API client for managing email grouping rules configuration.
 * Provides methods to load and save the rules that determine how emails are grouped in the UI.
 */
export function createGroupingRulesApi(connection: ApiConnection): {
	/** Loads the current email grouping rules configuration from the server. */
	loadRules(): Promise<Result<GroupingRulesConfig>>;
	/** Saves the given configuration to the server, replacing the stored one. */
	saveRules(config: GroupingRulesConfig): Promise<Result<JsonValue>>;
} {
	const request: Request = (url, options) => requestVia(connection, url, options);
	return {
		async loadRules(): Promise<Result<GroupingRulesConfig>> {
			const result: Result<JsonValue> = await request('/api/email-grouping-rules', {
				method: 'GET',
			});
			if (!result.ok) return result;
			const parseResult = groupingRulesConfigSchema.safeParse(result.value);
			if (parseResult.success) {
				return { ok: true, value: parseResult.data };
			} else {
				return { ok: false, error: new Error(parseResult.error.message) };
			}
		},
		saveRules(config: GroupingRulesConfig): Promise<Result<JsonValue>> {
			return request('/api/email-grouping-rules', {
				body: JSON.stringify(config),
				method: 'POST',
			});
		},
	};
}

export type GroupingRulesApi = ReturnType<typeof createGroupingRulesApi>;
