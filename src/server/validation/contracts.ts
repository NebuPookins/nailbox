import type {GroupingCondition, GroupingRule, GroupingRulesConfig} from '../../shared/types/grouping_rules.js';
import {ANTHROPIC_MODELS, MAX_FOLLOW_UP_BUSINESS_DAYS, RENDER_MODES, senderKeyFor, type AnthropicConfig, type AppConfig, type FollowUpReminderConfig, type GoogleOAuthSetupDto, type ProfileSetupDto, type RenderMode, type SenderRenderModeDto, type SenderRenderModes, type TrustedImageSenderDto, type TrustedImageSenders} from '../types/config.js';
import type {GoogleOAuthConfig, GmailMoveThreadDto, GmailMoveThreadResponseDto, GmailSendMessageDto, Rfc2822RequestDto} from '../types/auth.js';
import {emptyFollowUpState, type FollowUpState} from '../../shared/follow_up.js';
import {isStarred} from '../../shared/labels.js';
import type {
	PersistedMessage,
	PersistedThread,
	HideUntilDto,
	ThreadMessageDto,
} from '../types/thread.js';
import type {PersonDto, ThreadSummaryDto, ThreadSummaryFields} from '../../shared/types/thread.js';

/**
 * Whether value has the shape of a Gmail thread ID, which is also the file
 * name a thread is cached under.
 */
export function isThreadId(value: string): boolean {
	return /^[0-9a-z]+$/.test(value);
}

function makeValidationError(message: string): Error & {code: string} {
	const error = new Error(message) as Error & {code: string};
	error.code = 'INVALID_CONTRACT';
	return error;
}

function assertObject(value: unknown, name: string): asserts value is Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw makeValidationError(`${name} must be an object`);
	}
}

function assertArray(value: unknown, name: string): asserts value is unknown[] {
	if (!Array.isArray(value)) {
		throw makeValidationError(`${name} must be an array`);
	}
}

function assertString(value: unknown, name: string): asserts value is string {
	if (typeof value !== 'string') {
		throw makeValidationError(`${name} must be a string, but was ${typeof value} ${JSON.stringify(value)}`);
	}
}

function assertStringArray(value: unknown, name: string): asserts value is string[] {
	assertArray(value, name);
	value.forEach((item, index) => assertString(item, `${name}[${index}]`));
}

function assertOptionalString(value: unknown, name: string): asserts value is string | null | undefined {
	if (value !== undefined && value !== null && typeof value !== 'string') {
		throw makeValidationError(`${name} must be a string when provided`);
	}
}

function assertNumber(value: unknown, name: string): asserts value is number {
	if (typeof value !== 'number' || Number.isNaN(value)) {
		throw makeValidationError(`${name} must be a number`);
	}
}

function assertOneOf<const T>(value: unknown, allowedValues: readonly T[], name: string): asserts value is T {
	if (!(allowedValues as unknown[]).includes(value)) {
		throw makeValidationError(`${name} is invalid`);
	}
}

function normalizeGroupingCondition(condition: unknown, index: number): GroupingCondition {
	assertObject(condition, `rules[${index}] condition`);
	const condType = condition['type'];
	const condValue = condition['value'];
	assertString(condType, `rules[${index}] condition.type`);
	assertString(condValue, `rules[${index}] condition.value`);
	assertOneOf(condType, ['sender_name', 'sender_email', 'subject'] as const, `rules[${index}] condition.type`);
	return {
		type: condType,
		value: condValue,
	};
}

function normalizeGroupingRule(rule: unknown, index: number): GroupingRule {
	assertObject(rule, `rules[${index}]`);
	const name = rule['name'];
	const conditions = rule['conditions'];
	assertString(name, `rules[${index}].name`);
	assertArray(conditions, `rules[${index}].conditions`);
	const priority = rule['priority'] === undefined ? 50 : Number(rule['priority']);
	if (Number.isNaN(priority)) {
		throw makeValidationError(`rules[${index}].priority must be numeric`);
	}
	const sortType: 'shortest' | 'mostRecent' = rule['sortType'] === 'shortest' ? 'shortest' : 'mostRecent';
	return {
		name,
		priority,
		sortType,
		conditions: conditions.map((condition) => normalizeGroupingCondition(condition, index)),
	};
}

export function normalizeGroupingRulesConfig(value: unknown): GroupingRulesConfig {
	if (value === undefined || value === null) {
		return {rules: []};
	}
	assertObject(value, 'emailGroupingRules');
	const rawRules = value['rules'] === undefined ? [] : value['rules'];
	assertArray(rawRules, 'emailGroupingRules.rules');
	return {
		rules: rawRules.map((rule, index) => normalizeGroupingRule(rule, index)),
	};
}

function isRenderMode(value: unknown): value is RenderMode {
	return RENDER_MODES.some((mode) => mode === value);
}

function normalizeRenderMode(value: unknown, name: string): RenderMode {
	if (!isRenderMode(value)) {
		throw makeValidationError(`${name} must be one of ${RENDER_MODES.join(', ')}`);
	}
	return value;
}

function normalizeSenderEmail(value: unknown, name: string): string {
	assertString(value, name);
	const email = senderKeyFor(value);
	if (email.length === 0) {
		throw makeValidationError(`${name} is required`);
	}
	return email;
}

export function normalizeSenderRenderModes(value: unknown): SenderRenderModes {
	if (value === undefined || value === null) {
		return {};
	}
	assertObject(value, 'senderRenderModes');
	return Object.fromEntries(
		Object.entries(value).map(([email, mode]) => [
			normalizeSenderEmail(email, 'senderRenderModes key'),
			normalizeRenderMode(mode, `senderRenderModes[${JSON.stringify(email)}]`),
		]),
	);
}

export function normalizeSenderRenderModeDto(value: unknown): SenderRenderModeDto {
	assertObject(value, 'senderRenderMode');
	return {
		senderEmail: normalizeSenderEmail(value['senderEmail'], 'senderRenderMode.senderEmail'),
		mode: normalizeRenderMode(value['mode'], 'senderRenderMode.mode'),
	};
}

export function normalizeTrustedImageSenders(value: unknown): TrustedImageSenders {
	if (value === undefined || value === null) {
		return [];
	}
	assertArray(value, 'trustedImageSenders');
	return [...new Set(value.map((email) => normalizeSenderEmail(email, 'trustedImageSenders entry')))];
}

export function normalizeTrustedImageSenderDto(value: unknown): TrustedImageSenderDto {
	assertObject(value, 'trustedImageSender');
	return {senderEmail: normalizeSenderEmail(value['senderEmail'], 'trustedImageSender.senderEmail')};
}

function normalizeGoogleOAuthConfig(value: unknown): GoogleOAuthConfig {
	if (value === undefined || value === null) {
		return {};
	}
	assertObject(value, 'googleOAuth');
	const fields = {
		clientId: value['clientId'],
		clientSecret: value['clientSecret'],
		redirectUri: value['redirectUri'],
		accessToken: value['accessToken'],
		accessTokenExpiresAt: value['accessTokenExpiresAt'],
		refreshToken: value['refreshToken'],
		scope: value['scope'],
		connectedEmailAddress: value['connectedEmailAddress'],
	} as const;
	for (const [key, val] of Object.entries(fields)) {
		assertOptionalString(val, `googleOAuth.${key}`);
	}
	const result: GoogleOAuthConfig = {};
	for (const [key, val] of Object.entries(fields) as [keyof GoogleOAuthConfig, unknown][]) {
		if (val !== undefined && val !== null) {
			(result as Record<string, unknown>)[key] = val;
		}
	}
	return result;
}

export function normalizeAnthropicConfig(value: unknown): AnthropicConfig {
	if (value === undefined || value === null) return {};
	assertObject(value, 'anthropic');
	const apiKey = value['apiKey'];
	const model = value['model'];
	assertOptionalString(apiKey, 'anthropic.apiKey');
	if (model !== undefined && model !== null) {
		assertString(model, 'anthropic.model');
		assertOneOf(model, ANTHROPIC_MODELS, 'anthropic.model');
	}
	return {
		...(typeof apiKey === 'string' && apiKey.trim() ? {apiKey: apiKey.trim()} : {}),
		...(typeof model === 'string' ? {model} : {}),
	};
}

export function normalizeFollowUpReminderConfig(value: unknown): FollowUpReminderConfig {
	assertObject(value, 'followUpReminder');
	const businessDays = value['businessDays'];
	if (typeof businessDays !== 'number' || !Number.isInteger(businessDays) || businessDays < 1 || businessDays > MAX_FOLLOW_UP_BUSINESS_DAYS) {
		throw makeValidationError(`followUpReminder.businessDays must be a whole number from 1 to ${MAX_FOLLOW_UP_BUSINESS_DAYS}`);
	}
	return {businessDays};
}

export function normalizeAppConfig(value: unknown): AppConfig {
	if (value === undefined || value === null) {
		return {
			googleOAuth: {},
			emailGroupingRules: {rules: []},
			senderRenderModes: {},
			trustedImageSenders: [],
		};
	}
	assertObject(value, 'config');
	const rawPort = value['port'];
	if (rawPort !== undefined) {
		assertNumber(rawPort, 'config.port');
	}
	const clientId = value['clientId'];
	assertOptionalString(clientId, 'config.clientId');
	const result: AppConfig = {
		googleOAuth: normalizeGoogleOAuthConfig(value['googleOAuth']),
		emailGroupingRules: normalizeGroupingRulesConfig(value['emailGroupingRules']),
		senderRenderModes: normalizeSenderRenderModes(value['senderRenderModes']),
		trustedImageSenders: normalizeTrustedImageSenders(value['trustedImageSenders']),
		anthropic: normalizeAnthropicConfig(value['anthropic']),
	};
	if (value['followUpReminder'] !== undefined && value['followUpReminder'] !== null) {
		result.followUpReminder = normalizeFollowUpReminderConfig(value['followUpReminder']);
	}
	if (rawPort !== undefined) {
		result.port = rawPort as number;
	}
	if (clientId !== undefined && clientId !== null) {
		result.clientId = clientId;
	}
	return result;
}

export function normalizeProfileSetupDto(value: unknown, defaultRedirectUri: unknown, existingAnthropic: AnthropicConfig): ProfileSetupDto {
	assertObject(value, 'profileSetup');
	const googleOAuth = normalizeGoogleOAuthSetupDto(value, defaultRedirectUri);
	const rawKey = value['anthropicApiKey'];
	assertOptionalString(rawKey, 'anthropicApiKey');
	const rawModel = value['anthropicModel'];
	const anthropic = normalizeAnthropicConfig({
		apiKey: typeof rawKey === 'string' && rawKey.trim() ? rawKey : existingAnthropic.apiKey,
		model: rawModel === undefined || rawModel === null || rawModel === '' ? existingAnthropic.model ?? ANTHROPIC_MODELS[0] : rawModel,
	});
	const rawBusinessDays = value['followUpBusinessDays'];
	const followUpReminder = normalizeFollowUpReminderConfig({
		businessDays: typeof rawBusinessDays === 'string' && rawBusinessDays.trim() !== '' ? Number(rawBusinessDays) : rawBusinessDays,
	});
	return {googleOAuth, anthropic, followUpReminder};
}

export function normalizeGoogleOAuthSetupDto(value: unknown, defaultRedirectUri: unknown): GoogleOAuthSetupDto {
	assertObject(value, 'googleOAuthSetup');
	const clientId = typeof value['clientId'] === 'string' ? value['clientId'].trim() : '';
	const clientSecret = typeof value['clientSecret'] === 'string' ? value['clientSecret'].trim() : '';
	const fallbackRedirectUri = typeof defaultRedirectUri === 'string' ? defaultRedirectUri : '';
	const redirectUri = typeof value['redirectUri'] === 'string'
		? value['redirectUri'].trim()
		: fallbackRedirectUri.trim();
	if (clientId.length === 0) {
		throw makeValidationError('googleOAuthSetup.clientId is required');
	}
	if (clientSecret.length === 0) {
		throw makeValidationError('googleOAuthSetup.clientSecret is required');
	}
	if (redirectUri.length === 0) {
		throw makeValidationError('googleOAuthSetup.redirectUri is required');
	}
	return {
		clientId,
		clientSecret,
		redirectUri,
	};
}

function normalizePersistedMessage(message: unknown, index: number): PersistedMessage {
	assertObject(message, `thread.messages[${index}]`);
	assertString(message['id'], `thread.messages[${index}].id`);
	if (message['threadId'] !== undefined) {
		assertOptionalString(message['threadId'], `thread.messages[${index}].threadId`);
	}
	assertArray(message['labelIds'], `thread.messages[${index}].labelIds`);
	if (!(typeof message['internalDate'] === 'string' || typeof message['internalDate'] === 'number')) {
		throw makeValidationError(`thread.messages[${index}].internalDate must be a string or number`);
	}
	const payload = message['payload'];
	assertObject(payload, `thread.messages[${index}].payload`);
	assertArray(payload['headers'], `thread.messages[${index}].payload.headers`);
	return message as unknown as PersistedMessage;
}

export function validatePersistedThread(value: unknown): PersistedThread {
	assertObject(value, 'thread');
	assertString(value['id'], 'thread.id');
	const messages = value['messages'];
	assertArray(messages, 'thread.messages');
	messages.forEach((message, index) => normalizePersistedMessage(message, index));
	return value as unknown as PersistedThread;
}

export function validateThreadPayload(value: unknown): PersistedThread {
	return validatePersistedThread(value);
}

function normalizePerson(value: unknown, name: string): PersonDto {
	assertObject(value, name);
	const personName = value['name'];
	const personEmail = value['email'];
	assertString(personName, `${name}.name`);
	if (personEmail !== undefined) {
		assertString(personEmail, `${name}.email`);
	}
	return {
		name: personName,
		email: personEmail as string | undefined,
	};
}

/** The parts of a thread summary that don't depend on the time or on the user's later choices. */
export function normalizeThreadSummaryFields(value: unknown): Omit<ThreadSummaryFields, 'type' | 'followUpFacts'> {
	assertObject(value, 'threadSummary');
	const threadId = value['threadId'];
	assertString(threadId, 'threadSummary.threadId');
	const senders = value['senders'];
	assertArray(senders, 'threadSummary.senders');
	const receivers = value['receivers'];
	assertArray(receivers, 'threadSummary.receivers');
	const lastUpdated = value['lastUpdated'];
	assertNumber(lastUpdated, 'threadSummary.lastUpdated');
	const lastReceived = value['lastReceived'];
	if (lastReceived !== null) {
		assertNumber(lastReceived, 'threadSummary.lastReceived');
	}
	const subject = value['subject'];
	assertString(subject, 'threadSummary.subject');
	const snippet = value['snippet'];
	if (snippet !== null) {
		assertString(snippet, 'threadSummary.snippet');
	}
	const messageIds = value['messageIds'];
	assertStringArray(messageIds, 'threadSummary.messageIds');
	const labelIds = value['labelIds'];
	assertStringArray(labelIds, 'threadSummary.labelIds');
	const totalTimeToReadSeconds = value['totalTimeToReadSeconds'];
	assertNumber(totalTimeToReadSeconds, 'threadSummary.totalTimeToReadSeconds');
	const recentMessageReadTimeSeconds = value['recentMessageReadTimeSeconds'];
	assertNumber(recentMessageReadTimeSeconds, 'threadSummary.recentMessageReadTimeSeconds');
	return {
		threadId,
		senders: senders.map((sender, index) => normalizePerson(sender, `threadSummary.senders[${index}]`)),
		receivers: receivers.map((receiver, index) => normalizePerson(receiver, `threadSummary.receivers[${index}]`)),
		lastUpdated,
		lastReceived,
		subject,
		snippet,
		messageIds: [...messageIds],
		labelIds: [...labelIds],
		totalTimeToReadSeconds,
		recentMessageReadTimeSeconds,
	};
}

export function normalizeThreadSummaryDto(value: unknown): ThreadSummaryDto {
	assertObject(value, 'threadSummary');
	const fields = normalizeThreadSummaryFields(value);
	const visibility = value['visibility'];
	assertString(visibility, 'threadSummary.visibility');
	assertOneOf(visibility, ['updated', 'visible', 'when-i-have-time', 'hidden', 'stale'] as const, 'threadSummary.visibility');
	const isWhenIHaveTime = value['isWhenIHaveTime'];
	if (typeof isWhenIHaveTime !== 'boolean') {
		throw makeValidationError('threadSummary.isWhenIHaveTime must be a boolean');
	}
	const awaitingReply = value['awaitingReply'];
	if (typeof awaitingReply !== 'boolean') {
		throw makeValidationError('threadSummary.awaitingReply must be a boolean');
	}
	return {
		type: 'thread' as const,
		...fields,
		visibility,
		isWhenIHaveTime,
		awaitingReply,
		starred: isStarred(fields),
	};
}

/**
 * Reads data/followUps.json. A missing file, or one without trackingSince,
 * starts tracking at `now`.
 */
export function normalizeFollowUpState(value: unknown, now: number): FollowUpState {
	if (value === undefined || value === null || (typeof value === 'object' && !('trackingSince' in value))) {
		return emptyFollowUpState(now);
	}
	assertObject(value, 'followUps');
	const trackingSince = value['trackingSince'];
	assertNumber(trackingSince, 'followUps.trackingSince');
	const rawNoReplyNeeded = value['noReplyNeeded'] ?? {};
	assertObject(rawNoReplyNeeded, 'followUps.noReplyNeeded');
	const noReplyNeeded = Object.fromEntries(Object.entries(rawNoReplyNeeded).map(([threadId, messageId]): [string, string] => {
		assertString(messageId, `followUps.noReplyNeeded.${threadId}`);
		return [threadId, messageId];
	}));
	const rawNotRealReplies = value['notRealReplies'] ?? {};
	assertObject(rawNotRealReplies, 'followUps.notRealReplies');
	const notRealReplies = Object.fromEntries(Object.entries(rawNotRealReplies).map(([threadId, messageIds]): [string, string[]] => {
		assertStringArray(messageIds, `followUps.notRealReplies.${threadId}`);
		return [threadId, messageIds];
	}));
	return {trackingSince, noReplyNeeded, notRealReplies};
}

export function normalizeThreadMessageDto(value: unknown): ThreadMessageDto {
	assertObject(value, 'threadMessage');
	const deleted = value['deleted'];
	if (typeof deleted !== 'boolean') {
		throw makeValidationError('threadMessage.deleted must be a boolean');
	}
	const messageId = value['messageId'];
	assertString(messageId, 'threadMessage.messageId');
	const from = value['from'];
	assertArray(from, 'threadMessage.from');
	const senderVerification = value['senderVerification'];
	if (senderVerification !== 'verified' && senderVerification !== 'unverified') {
		throw makeValidationError("threadMessage.senderVerification must be 'verified' or 'unverified'");
	}
	const to = value['to'];
	assertArray(to, 'threadMessage.to');
	const date = value['date'];
	assertNumber(date, 'threadMessage.date');
	const body = value['body'];
	assertObject(body, 'threadMessage.body');
	const bodyOriginal = body['original'];
	assertString(bodyOriginal, 'threadMessage.body.original');
	const bodyHtml = body['html'];
	assertString(bodyHtml, 'threadMessage.body.html');
	const bodyPlainText = body['plainText'];
	assertString(bodyPlainText, 'threadMessage.body.plainText');
	const wordcount = value['wordcount'];
	assertNumber(wordcount, 'threadMessage.wordcount');
	const timeToReadSeconds = value['timeToReadSeconds'];
	assertNumber(timeToReadSeconds, 'threadMessage.timeToReadSeconds');
	const attachments = value['attachments'];
	assertArray(attachments, 'threadMessage.attachments');
	return {
		deleted,
		messageId,
		from: from.map((person, index) => {
			if (person === null) {
				return null;
			}
			return normalizePerson(person, `threadMessage.from[${index}]`);
		}),
		senderVerification,
		to: to.map((person, index) => normalizePerson(person, `threadMessage.to[${index}]`)),
		date,
		body: {
			original: bodyOriginal,
			html: bodyHtml,
			plainText: bodyPlainText,
		},
		wordcount,
		timeToReadSeconds,
		attachments: attachments.map((attachment, index) => {
			assertObject(attachment, `threadMessage.attachments[${index}]`);
			const filename = attachment['filename'];
			const size = attachment['size'];
			const attachmentId = attachment['attachmentId'];
			assertString(filename, `threadMessage.attachments[${index}].filename`);
			assertNumber(size, `threadMessage.attachments[${index}].size`);
			assertString(attachmentId, `threadMessage.attachments[${index}].attachmentId`);
			return {
				filename,
				size,
				attachmentId,
			};
		}),
	};
}

/** Gmail message ids, which are lower-case alphanumeric. */
function normalizeSeenIds(value: unknown, name: string): string[] {
	assertStringArray(value, name);
	value.forEach((id, index) => {
		if (!/^[a-z0-9]+$/.test(id)) {
			throw makeValidationError(`${name}[${index}] is not a message id: ${JSON.stringify(id)}`);
		}
	});
	return [...value];
}

/** What a client says the user had seen of a thread it is taking out of the inbox. */
export function normalizeSeenMessageIdsDto(value: unknown): {seenMessageIds: string[]} {
	assertObject(value, 'request body');
	return {seenMessageIds: normalizeSeenIds(value['seenMessageIds'], 'seenMessageIds')};
}

/** Like normalizeSeenMessageIdsDto, per member of a bundle. */
export function normalizeBundleSeenMessageIdsDto(value: unknown): {seenByThreadId: ReadonlyMap<string, readonly string[]>} {
	assertObject(value, 'request body');
	const byThreadId = value['seenMessageIdsByThreadId'];
	assertObject(byThreadId, 'seenMessageIdsByThreadId');
	return {
		seenByThreadId: new Map(Object.entries(byThreadId).map(([threadId, ids]) => (
			[threadId, normalizeSeenIds(ids, `seenMessageIdsByThreadId.${threadId}`)]
		))),
	};
}

function normalizeSeenThrough(value: unknown, name: string): number {
	assertNumber(value, name);
	if (!Number.isFinite(value) || value < 0) {
		throw makeValidationError(`${name} must be a time in milliseconds`);
	}
	return value;
}

/** How far the user had seen into each member of a bundle they are hiding; empty if not said. */
export function normalizeBundleSeenThroughDto(value: unknown): ReadonlyMap<string, number> {
	assertObject(value, 'hideUntil');
	const byThreadId = value['seenThroughByThreadId'];
	if (byThreadId === undefined) {
		return new Map();
	}
	assertObject(byThreadId, 'seenThroughByThreadId');
	return new Map(Object.entries(byThreadId).map(([threadId, time]) => (
		[threadId, normalizeSeenThrough(time, `seenThroughByThreadId.${threadId}`)]
	)));
}

export function normalizeHideUntilDto(value: unknown): HideUntilDto {
	assertObject(value, 'hideUntil');
	const seenThrough = value['seenThrough'] === undefined
		? {}
		: {seenThrough: normalizeSeenThrough(value['seenThrough'], 'hideUntil.seenThrough')};
	const type = value['type'];
	assertString(type, 'hideUntil.type');
	switch (type) {
		case 'timestamp': {
			const timestamp = Number(value['value']);
			if (Number.isNaN(timestamp)) {
				throw makeValidationError('hideUntil.value must be numeric for timestamp hideUntil');
			}
			return {
				type: 'timestamp',
				value: timestamp,
				...seenThrough,
			};
		}
		case 'when-i-have-time':
			return {type: 'when-i-have-time', ...seenThrough};
		default:
			throw makeValidationError('hideUntil.type is invalid');
	}
}

/** The body of POST /api/threads/:threadId/not-a-real-reply/undo. */
export function normalizeMessageIdsDto(value: unknown): {messageIds: string[]} {
	assertObject(value, 'messageIds');
	const messageIds = value['messageIds'];
	assertStringArray(messageIds, 'messageIds.messageIds');
	if (messageIds.length === 0) {
		throw makeValidationError('messageIds.messageIds must not be empty');
	}
	return {messageIds};
}

export function normalizeGmailMoveThreadDto(value: unknown): GmailMoveThreadDto {
	assertObject(value, 'gmailMoveThread');
	const labelId = value['labelId'];
	assertString(labelId, 'gmailMoveThread.labelId');
	if (labelId.length === 0) {
		throw makeValidationError('gmailMoveThread.labelId is required');
	}
	return {
		labelId,
	};
}

export function normalizeGmailMoveThreadResponseDto(value: unknown): GmailMoveThreadResponseDto {
	assertObject(value, 'gmailMoveThreadResponse');
	const addedLabelIds = value['addedLabelIds'];
	assertStringArray(addedLabelIds, 'gmailMoveThreadResponse.addedLabelIds');
	if (addedLabelIds.some((labelId) => labelId.length === 0 || labelId === 'INBOX')) {
		throw makeValidationError('gmailMoveThreadResponse.addedLabelIds must hold label ids other than INBOX');
	}
	return {
		addedLabelIds,
	};
}

export function normalizeGmailSendMessageDto(value: unknown): GmailSendMessageDto {
	assertObject(value, 'gmailSendMessage');
	const threadId = value['threadId'];
	const raw = value['raw'];
	assertString(threadId, 'gmailSendMessage.threadId');
	assertString(raw, 'gmailSendMessage.raw');
	if (threadId.length === 0) {
		throw makeValidationError('gmailSendMessage.threadId is required');
	}
	if (raw.length === 0) {
		throw makeValidationError('gmailSendMessage.raw is required');
	}
	return {
		threadId,
		raw,
	};
}

export function normalizeRfc2822RequestDto(value: unknown): Rfc2822RequestDto {
	assertObject(value, 'rfc2822Request');
	const threadId = value['threadId'];
	const body = value['body'];
	const inReplyTo = value['inReplyTo'];
	const myEmail = value['myEmail'];
	assertString(threadId, 'rfc2822Request.threadId');
	assertString(body, 'rfc2822Request.body');
	assertString(inReplyTo, 'rfc2822Request.inReplyTo');
	assertString(myEmail, 'rfc2822Request.myEmail');
	const normalized = {
		threadId,
		body,
		inReplyTo,
		myEmail,
	};
	Object.entries(normalized).forEach(([key, fieldValue]) => {
		if (fieldValue.length === 0) {
			throw makeValidationError(`rfc2822Request.${key} is required`);
		}
	});
	return normalized;
}

export {makeValidationError};
