/**
 * What the thread viewer shows of a downloaded thread, and how a newer download
 * changes it without disturbing what the user is doing.
 */
import {sameItems} from '../../helpers/arrays.js';
import type {ListedThreadMessageDto} from '../server/types/thread.js';
import type {ThreadDataResponse} from './api.js';
import {humanizeDuration} from './display_format.js';
import {seenInViewer, type SeenThread} from './seen_thread.js';

export type ViewerMessage = ListedThreadMessageDto & {readonly duration?: string};

export interface ShownThread {
	/** The messages displayed. */
	readonly messages: readonly ViewerMessage[];
	/** Displayed messages that arrived after the thread was opened and haven't been on screen yet. */
	readonly unseenIds: ReadonlySet<string>;
	/** Deleted messages, which aren't displayed. */
	readonly deletedCount: number;
	readonly inInbox: boolean;
	/** Replies to my latest message. */
	readonly replyMessageIds: readonly string[];
}

export function shownThreadOf(data: ThreadDataResponse): ShownThread {
	const messages = data.messages
		.filter((message) => !message.deleted)
		.map((message) => ({...message, duration: humanizeDuration(message.timeToReadSeconds ?? 0)}));
	return {
		messages,
		unseenIds: new Set(),
		deletedCount: data.messages.length - messages.length,
		inInbox: data.inInbox,
		replyMessageIds: data.replyMessageIds,
	};
}

/**
 * The displayed message, with the downloaded summary if that is newer. Never
 * anything less, as the download may have been asked for before the user
 * summarized the message here.
 */
function withNewerSummary(displayed: ViewerMessage, {summary}: ViewerMessage): ViewerMessage {
	const isNewer = summary !== undefined
		&& (displayed.summary === undefined || Date.parse(summary.createdAt) > Date.parse(displayed.summary.createdAt));
	return isNewer ? {...displayed, summary} : displayed;
}

/**
 * `view` updated to a newer download, in the download's order: messages already
 * displayed stay as they are but for a newer summary, new ones are unseen, and
 * deleted ones are dropped. Returns `view` itself if nothing changed.
 */
export function updatedView<V extends ShownThread>(view: V, data: ThreadDataResponse): V {
	const fresh = shownThreadOf(data);
	const freshIds = new Set(fresh.messages.map((message) => message.messageId));
	const displayed = new Map(view.messages.map((message) => [message.messageId, message]));
	const arrivals = fresh.messages.filter((message) => !displayed.has(message.messageId));
	const messages = fresh.messages.map((message) => {
		const shown = displayed.get(message.messageId);
		return shown === undefined ? message : withNewerSummary(shown, message);
	});
	const unchanged = sameItems(messages, view.messages)
		&& fresh.deletedCount === view.deletedCount
		&& fresh.inInbox === view.inInbox
		&& sameItems(fresh.replyMessageIds, view.replyMessageIds);
	if (unchanged) {
		return view;
	}
	const unseenIds = new Set([
		...[...view.unseenIds].filter((id) => freshIds.has(id)),
		...arrivals.map((message) => message.messageId),
	]);
	return {...view, ...fresh, messages, unseenIds};
}

/** `view` once these messages have been on screen. Returns `view` itself if none of them was unseen. */
export function markVisible<V extends ShownThread>(view: V, messageIds: readonly string[]): V {
	const unseenIds = new Set([...view.unseenIds].filter((id) => !messageIds.includes(id)));
	return unseenIds.size === view.unseenIds.size ? view : {...view, unseenIds};
}

/** What the user has seen of the displayed thread; null if nothing. */
export function seenOf(view: ShownThread): SeenThread | null {
	return seenInViewer(view.messages.filter((message) => !view.unseenIds.has(message.messageId)));
}

/** The topmost message the user has yet to see, if any. */
export function firstUnseenId(view: ShownThread): string | null {
	return view.messages.find((message) => view.unseenIds.has(message.messageId))?.messageId ?? null;
}

/**
 * Whether to offer "Not a real reply". It stops every current reply counting, so
 * not while one of them is still unseen.
 */
export function offersNotARealReply(view: ShownThread): boolean {
	return view.replyMessageIds.length > 0 && !view.replyMessageIds.some((id) => view.unseenIds.has(id));
}

type RepliedToView = Pick<ShownThread, 'messages' | 'unseenIds'>;

/**
 * The message a reply answers: the one it was started against, while it is still
 * displayed. Otherwise the last one seen, so that a reply isn't tied to what the
 * user hasn't read; the last one displayed only if none has been seen.
 */
export function inReplyToOf({messages, unseenIds}: RepliedToView, startedAgainst: string | null): string | null {
	if (messages.some((message) => message.messageId === startedAgainst)) {
		return startedAgainst;
	}
	const lastSeen = messages.findLast((message) => !unseenIds.has(message.messageId));
	return (lastSeen ?? messages.at(-1))?.messageId ?? null;
}

/** What the reply is started against once its text is `text`, so a message arriving later doesn't change whom it answers. */
export function replyStartedAgainst(view: RepliedToView, startedAgainst: string | null, text: string): string | null {
	return text === '' ? null : startedAgainst ?? inReplyToOf(view, null);
}
