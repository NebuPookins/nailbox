/**
 * Follow-up reminders: a thread whose latest message from me got no reply
 * from any of the people I sent it to is raised (shown in "Awaiting reply")
 * once a configurable number of business days have passed.
 *
 * Everything here is pure; the persisted choices the user made live in
 * FollowUpState (see follow_up_repository.ts).
 */

export const DEFAULT_FOLLOW_UP_BUSINESS_DAYS = 3;

/** The parts of a message this module reads; models/message.ts's Message has them all. */
export interface FollowUpMessage {
	id(): string;
	labelIds(): string[];
	timestamp(): number;
	sender(): {email?: string | undefined} | null;
	/** Everyone the message was addressed to: To, Cc and Bcc. */
	addressees(): Array<{email?: string | undefined}>;
}

/**
 * Whether I wrote a message with these labels. Gmail labels mail sent from
 * any of my addresses (and from any client) SENT. Kept in one place so the
 * rule is easy to change, e.g. to only count some of my addresses; Gmail
 * sync fetches every thread with SENT mail, which any such rule narrows.
 */
export function hasMyMessageLabels(labelIds: readonly string[]): boolean {
	return labelIds.includes('SENT');
}

function isMyMessage(message: Pick<FollowUpMessage, 'labelIds'>): boolean {
	return hasMyMessageLabels(message.labelIds());
}

export interface SentMessageFacts {
	readonly messageId: string;
	readonly sentAt: number;
	/** Lower-cased addresses in the message's To, Cc and Bcc, except the sender's own (and variants of it, see mailboxOf). */
	readonly recipients: readonly string[];
}

export interface LaterMessageFacts {
	readonly messageId: string;
	/** Lower-cased From address, or null if the message has none. */
	readonly from: string | null;
}

/**
 * What a thread's messages say about my latest message in it, independent of
 * the time and of the user's choices, so it can be cached with the summary.
 */
export interface FollowUpFacts {
	readonly latestSent: SentMessageFacts;
	/** Messages that aren't mine and arrived after latestSent, oldest first. */
	readonly laterMessages: readonly LaterMessageFacts[];
}

function lowerCaseEmails(people: ReadonlyArray<{email?: string | undefined} | null>): string[] {
	return people.flatMap((person) => (person?.email ? [person.email.toLowerCase()] : []));
}

/**
 * The mailbox a lower-cased address delivers to, so variants of one address
 * compare equal: "me+tag@example.com" is "me@example.com", and Gmail also
 * ignores dots before the "@".
 *
 * Only for deciding whether to remind: don't use it to choose who gets mail
 * (e.g. reply-all), where a wrong match would drop a real recipient.
 */
function mailboxOf(address: string): string {
	const at = address.lastIndexOf('@');
	if (at < 0) {
		return address;
	}
	const domain = address.slice(at + 1);
	const untagged = address.slice(0, at).replace(/(?<=.)\+.*$/, '');
	const isGmail = domain === 'gmail.com' || domain === 'googlemail.com';
	return isGmail ? `${untagged.replaceAll('.', '')}@gmail.com` : `${untagged}@${domain}`;
}

/**
 * Null if I never wrote in the thread. Deleted (trashed) messages are
 * ignored: deleting my latest message, or the whole thread, says the matter
 * is done, so it needs no further reminders.
 */
export function followUpFactsOf(messages: readonly FollowUpMessage[]): FollowUpFacts | null {
	const chronological = messages.filter((message) => !message.labelIds().includes('TRASH')).toSorted((a, b) => a.timestamp() - b.timestamp());
	const latestSent = chronological.findLast(isMyMessage);
	if (latestSent === undefined) {
		return null;
	}
	const sentAt = latestSent.timestamp();
	const [myMailbox] = lowerCaseEmails([latestSent.sender()]).map(mailboxOf);
	return {
		latestSent: {
			messageId: latestSent.id(),
			sentAt,
			recipients: [...new Set(lowerCaseEmails(latestSent.addressees()))].filter((address) => mailboxOf(address) !== myMailbox),
		},
		laterMessages: chronological
			.filter((message) => message.timestamp() > sentAt && !isMyMessage(message))
			.map((message) => ({messageId: message.id(), from: lowerCaseEmails([message.sender()])[0] ?? null})),
	};
}

/** The user's follow-up choices, persisted in data/followUps.json. */
export interface FollowUpState {
	/** Epoch ms the feature started; mail I sent before it isn't tracked. */
	readonly trackingSince: number;
	/**
	 * threadId -> id of my latest message when "No reply needed" was pressed.
	 * Only that message is exempt; a later one is tracked again.
	 */
	readonly noReplyNeeded: Readonly<Record<string, string>>;
	/** threadId -> ids of messages marked "Not a real reply" (e.g. autoreplies). */
	readonly notRealReplies: Readonly<Record<string, readonly string[]>>;
}

export function emptyFollowUpState(trackingSince: number): FollowUpState {
	return {trackingSince, noReplyNeeded: {}, notRealReplies: {}};
}

export function markNoReplyNeeded(state: FollowUpState, threadId: string, sentMessageId: string): FollowUpState {
	return {...state, noReplyNeeded: {...state.noReplyNeeded, [threadId]: sentMessageId}};
}

export function clearNoReplyNeeded(state: FollowUpState, threadId: string): FollowUpState {
	const {[threadId]: _cleared, ...noReplyNeeded} = state.noReplyNeeded;
	return {...state, noReplyNeeded};
}

export function ignoreReplies(state: FollowUpState, threadId: string, messageIds: readonly string[]): FollowUpState {
	const ignored = [...new Set([...(state.notRealReplies[threadId] ?? []), ...messageIds])];
	return {...state, notRealReplies: {...state.notRealReplies, [threadId]: ignored}};
}

export function unignoreReplies(state: FollowUpState, threadId: string, messageIds: readonly string[]): FollowUpState {
	const {[threadId]: previouslyIgnored = [], ...others} = state.notRealReplies;
	const ignored = previouslyIgnored.filter((messageId) => !messageIds.includes(messageId));
	return {...state, notRealReplies: ignored.length > 0 ? {...others, [threadId]: ignored} : others};
}

/**
 * My latest message, if it is one I'm waiting on a reply for: sent since
 * tracking started to someone other than me, and not marked "No reply needed".
 */
function watchedSentMessage(threadId: string, facts: FollowUpFacts | null, state: FollowUpState): SentMessageFacts | null {
	if (
		facts === null
		|| facts.latestSent.sentAt < state.trackingSince
		|| state.noReplyNeeded[threadId] === facts.latestSent.messageId
		// Sent only to myself (e.g. a note): nobody can reply.
		|| facts.latestSent.recipients.length === 0
	) {
		return null;
	}
	return facts.latestSent;
}

/**
 * Messages from the people I sent my latest (watched) message to that arrived
 * after it and aren't marked "Not a real reply". Any of them ends tracking;
 * they are also what "Not a real reply" would ignore.
 */
export function replyMessageIds(threadId: string, facts: FollowUpFacts | null, state: FollowUpState): string[] {
	const sent = watchedSentMessage(threadId, facts, state);
	if (sent === null || facts === null) {
		return [];
	}
	const ignored = state.notRealReplies[threadId] ?? [];
	return facts.laterMessages
		.filter((message) => message.from !== null && sent.recipients.includes(message.from) && !ignored.includes(message.messageId))
		.map((message) => message.messageId);
}

/** Whether the thread is waiting on a reply (raised or not yet); independent of the time. */
export function isAwaitingReply(threadId: string, facts: FollowUpFacts | null, state: FollowUpState): boolean {
	return watchedSentMessage(threadId, facts, state) !== null && replyMessageIds(threadId, facts, state).length === 0;
}

/**
 * What a thread's messages and the user's choices say about following it up,
 * independent of the time. raiseAt is in epoch ms. It depends on the local
 * time zone (see addBusinessDays), so only the server computes it.
 */
export type FollowUp =
	| {readonly kind: 'untracked'}
	/**
	 * A reply ended the wait. Marked "Not a real reply", it would be 'waiting'
	 * again; hiddenUntilRaisedIfNotReal is what hiddenUntilRaised would then be.
	 */
	| {readonly kind: 'replied'; readonly raiseAt: number; readonly hiddenUntilRaisedIfNotReal: boolean}
	/**
	 * Waiting on a reply; raised from raiseAt on. hiddenUntilRaised: the newest
	 * message was marked "Not a real reply", so the thread stays out of the list
	 * until the reminder fires.
	 */
	| {readonly kind: 'waiting'; readonly raiseAt: number; readonly hiddenUntilRaised: boolean};

export function followUpOf({threadId, facts, state, businessDays}: {
	threadId: string;
	facts: FollowUpFacts | null;
	state: FollowUpState;
	businessDays: number;
}): FollowUp {
	const sent = watchedSentMessage(threadId, facts, state);
	if (sent === null || facts === null) {
		return {kind: 'untracked'};
	}
	const raiseAt = addBusinessDays(sent.sentAt, businessDays);
	const newestMessageId = facts.laterMessages.at(-1)?.messageId;
	const ignored = state.notRealReplies[threadId] ?? [];
	const newestIsIgnored = newestMessageId !== undefined && ignored.includes(newestMessageId);
	const replyIds = replyMessageIds(threadId, facts, state);
	// Any reply ends the wait, as the thread is watched (see isAwaitingReply).
	if (replyIds.length > 0) {
		const hiddenUntilRaisedIfNotReal = newestIsIgnored || (newestMessageId !== undefined && replyIds.includes(newestMessageId));
		return {kind: 'replied', raiseAt, hiddenUntilRaisedIfNotReal};
	}
	return {kind: 'waiting', raiseAt, hiddenUntilRaised: newestIsIgnored};
}

/** The follow-up once the replies are marked "Not a real reply"; unchanged if there is no reply. */
export function asNotARealReply(followUp: FollowUp): FollowUp {
	return followUp.kind === 'replied'
		? {kind: 'waiting', raiseAt: followUp.raiseAt, hiddenUntilRaised: followUp.hiddenUntilRaisedIfNotReal}
		: followUp;
}

export type FollowUpStatus =
	| {readonly kind: 'untracked'}
	/** Waiting on a reply, not raised yet; see FollowUp's hiddenUntilRaised. */
	| {readonly kind: 'waiting'; readonly hiddenUntilRaised: boolean}
	| {readonly kind: 'raised'};

/** Where the follow-up stands as of `now`. */
export function followUpStatusAt(followUp: FollowUp, now: number): FollowUpStatus {
	switch (followUp.kind) {
		case 'untracked':
		case 'replied':
			return {kind: 'untracked'};
		case 'waiting':
			return now >= followUp.raiseAt ? {kind: 'raised'} : {kind: 'waiting', hiddenUntilRaised: followUp.hiddenUntilRaised};
	}
}

export function followUpStatus({now, ...thread}: {
	threadId: string;
	facts: FollowUpFacts | null;
	state: FollowUpState;
	businessDays: number;
	now: number;
}): FollowUpStatus {
	return followUpStatusAt(followUpOf(thread), now);
}

/**
 * Whether a thread with this follow-up status shows in the list: an inbox
 * thread in its usual place unless "Not a real reply" hides it until the
 * reminder fires, and any raised thread in "Awaiting reply".
 */
export function isListed(inInbox: boolean, followUp: FollowUpStatus): boolean {
	switch (followUp.kind) {
		case 'raised':
			return true;
		case 'waiting':
			return inInbox && !followUp.hiddenUntilRaised;
		case 'untracked':
			return inInbox;
	}
}

function isWeekend(date: Date): boolean {
	return date.getDay() === 0 || date.getDay() === 6;
}

/**
 * The moment `days` business days (Monday to Friday, in the running
 * process's time zone, no holidays) after `start`, at the same time of day. E.g. Friday 3pm
 * plus 3 is Wednesday 3pm; Saturday 10am plus 1 is Monday 10am.
 */
export function addBusinessDays(start: number, days: number): number {
	const date = new Date(start);
	let remaining = days;
	while (remaining > 0) {
		date.setDate(date.getDate() + 1);
		if (!isWeekend(date)) {
			remaining -= 1;
		}
	}
	return date.getTime();
}
