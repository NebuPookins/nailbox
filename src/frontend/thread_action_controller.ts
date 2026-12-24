import type { HideUntilValue } from "./api.js";
import type { ActionQueue, FirstOutcome, Leftover, Queued, QueueEvent, SendFailure } from "./action_queue.js";
import { isShownDone, type WaitReason } from "./action_queue_state.js";
import { bundleKey, threadKey, type Operation, type Outcome, type Target } from "./action_operations.js";
import type { Messenger, MsgHandle, AnnouncementAction } from "./messenger_shim.js";
import type { ThreadListStore } from "./thread_list_store.js";
import { changeCount, droppedChanges, threadCount } from "./display_format.js";
import { bundleThreadIds, captureThreads, threadIdsOutsideInbox, type CapturedThread } from "../shared/mailbox_actions.js";
import { newBundleId } from "../shared/bundle_id.js";
import { seenInMailbox, type SeenBundle, type SeenThread } from "./seen_thread.js";
import type { NoReplyNeededPayload, SetStarredPayload } from "./thread_grouping.js";

interface Label {
	id: string;
	type?: string;
	name?: string;
	labelListVisibility?: string;
	hue?: number;
}

export interface ActionResult {
	ok: boolean;
	reason?: string;
}

interface OpenLabelPickerOpts {
	threadId?: string | null;
	subject?: string | null;
	setTitle(s: string): void;
	setThreadId(id: string): void;
	show(): void;
}

interface SwitchToLabelPickerOpts extends OpenLabelPickerOpts {
	hideThreadViewer(): void;
}

function reportMissingThreadId(actionMessenger: MsgHandle): ActionResult {
	actionMessenger.update({ type: 'error', message: 'Missing thread id.' });
	return {
		ok: false,
		reason: 'missing-thread-id',
	};
}

function defaultSuccessMessage(verb: string, threadId: string): string {
	return `Successfully ${verb} thread ${threadId}.`;
}

/** "1 was kept: a new message arrived." and the like; empty if all of them left. */
function bundleShortfall({ skippedThreadIds, failedThreadIds, retryableThreadIds }: Extract<Outcome, { kind: 'removed' }>): string {
	const kept = skippedThreadIds.length === 1
		? ['1 was kept: a new message arrived.']
		: [`${skippedThreadIds.length} were kept: new messages arrived.`];
	const failed = failedThreadIds.length - retryableThreadIds.length;
	return [
		...(skippedThreadIds.length > 0 ? kept : []),
		...(failed > 0 ? [`${failed} failed.`] : []),
		...(retryableThreadIds.length > 0 ? [`${retryableThreadIds.length} will be tried again.`] : []),
	].join(' ');
}

const WHEN_SENT: Readonly<Record<WaitReason, string>> = {
	'offline': "It will be sent when you're back online.",
	'sign-in': 'It will be sent once you sign in to Google again.',
	'unconfirmed': 'It will be sent shortly.',
	'later': 'It will be sent shortly.',
};

/** What an Undo button says while it works and once it has. */
interface UndoTexts {
	readonly start: string;
	readonly done: string;
	/** For a reverse that has to wait to be sent. */
	readonly waiting: string;
	/** For a failed reverse; the server's message if not given. */
	readonly failed?: (operation: Operation) => string;
}

/** How the announcement of an action ends. */
interface ConcludingTexts {
	readonly sent: string;
	/** e.g. "Archived.", followed by when it will be sent. */
	readonly waiting: string;
	readonly failed: string;
	/** Whether Undo is offered once it is sent. */
	readonly undoWhenSent: boolean;
}

/** How many failures a summary names; each also has its own announcement. */
const NAMED_FAILURES = 3;

function notSent({ description, message }: SendFailure): string {
	return `Not sent: ${description}. ${message}`;
}

function leftoverMessage({ description, reason }: Leftover): string {
	return reason === 'undone'
		? `Couldn't remove the undone change from this device, so it may still be sent: ${description}.`
		: `Couldn't remove a failed change from this device, so it may be tried again: ${description}.`;
}

function summaryOf(sent: number, failures: readonly SendFailure[]): string {
	const more = failures.length - NAMED_FAILURES;
	return [
		`Sent ${changeCount(sent)}.`,
		...failures.slice(0, NAMED_FAILURES).map(notSent),
		...(more > 0 ? [`And ${more} more not sent.`] : []),
	].join(' ');
}

const PLAIN_UNDO: UndoTexts = { start: 'Undoing...', done: 'Undone.', waiting: 'Undone.' };

const restoreUndo = (threadId: string): UndoTexts => ({
	start: `Restoring thread ${threadId}...`,
	done: `Restored thread ${threadId} to inbox.`,
	waiting: 'Restored to inbox.',
});

const restoreBundleUndo = (count: number): UndoTexts => ({
	start: `Restoring ${threadCount(count)}...`,
	done: `Restored ${threadCount(count)} to inbox.`,
	waiting: `Restored ${threadCount(count)} to inbox.`,
	failed: (reverse) => `Undo failed for thread ${'threadId' in reverse ? reverse.threadId : ''}.`,
});

/** The texts for undoing each kind of operation, wherever its Undo button is. */
function undoTexts(operation: Operation): UndoTexts {
	switch (operation.type) {
		case 'archive':
		case 'trash':
			return restoreUndo(operation.threadId);
		case 'spam':
			return {
				start: `Removing spam report for thread ${operation.threadId}...`,
				done: `Removed spam report for thread ${operation.threadId}.`,
				waiting: 'Removed the spam report.',
			};
		case 'noReplyNeeded':
			return {
				start: `Waiting for a reply in thread ${operation.threadId} again...`,
				done: `Waiting for a reply in thread ${operation.threadId} again.`,
				waiting: 'Waiting for a reply again.',
			};
		case 'notARealReply':
			return {
				start: `Counting the reply in thread ${operation.threadId} again...`,
				done: `The reply in thread ${operation.threadId} counts again.`,
				waiting: 'The reply counts again.',
			};
		case 'move':
			return {
				start: `Moving thread ${operation.threadId} back to inbox...`,
				done: `Moved thread ${operation.threadId} back to inbox.`,
				waiting: 'Moved back to inbox.',
			};
		case 'archiveBundle':
			return restoreBundleUndo(Object.keys(operation.seen).length);
		default:
			return PLAIN_UNDO;
	}
}

export function filterSelectableLabels(labels: Label[]): Label[] {
	return labels
		.filter((label) => label.labelListVisibility !== 'labelHide')
		.filter((label) => label.id !== 'SENT' && label.id !== 'DRAFT')
		.filter((label) => (
			label.id !== 'INBOX' &&
			label.id !== 'IMPORTANT' &&
			label.id !== 'STARRED' &&
			label.id !== 'TRASH' &&
			label.id !== 'UNREAD'
		));
}

export function createThreadActionController({
	queue,
	messengerGetter,
	threadList,
	refreshThreadList,
	forgetThreadData,
	now = Date.now,
}: {
	/** Shows, saves and sends each action. */
	queue: Pick<ActionQueue, 'add' | 'undo' | 'canUndo' | 'latestOn' | 'onEvent'>;
	messengerGetter: () => Messenger;
	threadList: Pick<ThreadListStore, 'mailbox'>;
	/** Refetches the list, after changes the server doesn't broadcast. */
	refreshThreadList: () => void;
	/** Drops the downloaded copy of a thread, after a change to it that adds no message. */
	forgetThreadData: (threadId: string) => void;
	now?: () => number;
}) {
	/** The announcements that offer to undo, by action id. */
	const offeringUndo = new Map<string, MsgHandle>();
	/** How each action taken here turned out, by its id, for a repeated tap. */
	const results = new Map<string, Promise<ActionResult>>();

	function onQueueEvent(event: QueueEvent): void {
		switch (event.kind) {
			case 'sent': {
				const { operation } = event;
				if (operation.type === 'star' || operation.type === 'unstar' || operation.type === 'createBundle' || operation.type === 'editBundle' || operation.type === 'ungroup') {
					// The server only broadcasts when the cached copy changed, if at all.
					refreshThreadList();
				} else if (operation.type === 'notARealReply' || operation.type === 'unmarkNotARealReply') {
					forgetThreadData(operation.threadId);
				}
				return;
			}
			case 'summary': {
				const message = summaryOf(event.sent, event.failures);
				const type = event.failures.length > 0 ? 'error' : 'success';
				messengerGetter().info(message).update({ type, message });
				return;
			}
			case 'failed':
				messengerGetter().error(notSent(event));
				return;
			case 'dropped':
				messengerGetter().error(droppedChanges('Another Gmail account is connected', event.count));
				return;
			case 'not-removed':
				messengerGetter().error(leftoverMessage(event));
				return;
			case 'elsewhere':
				refreshThreadList();
				return;
			case 'sign-in-needed':
			case 'account-check-needed':
				return;
		}
	}
	queue.onEvent(onQueueEvent);

	function capture(threadIds: readonly string[]): CapturedThread[] {
		const mailbox = threadList.mailbox();
		return mailbox === null ? [] : captureThreads(mailbox, threadIds);
	}

	function captureOne(threadId: string): CapturedThread | null {
		return capture([threadId])[0] ?? null;
	}

	/** The thread's subject in quotes, for describing a waiting action. */
	function named(threadId: string): string {
		const subject = threadList.mailbox()?.threads.find((thread) => thread.threadId === threadId)?.subject;
		return subject ? `"${subject}"` : 'a thread';
	}

	/** The result of the action this one repeats; null if it isn't a repeat. */
	function repeatOf(operation: Target): Promise<ActionResult> | null {
		const key = 'bundleId' in operation ? bundleKey(operation.bundleId) : threadKey(operation.threadId);
		const latest = queue.latestOn(key);
		const mailbox = threadList.mailbox();
		if (latest === null || mailbox === null || !isShownDone(operation, mailbox, latest, now())) {
			return null;
		}
		console.info('Ignoring a repeated action', { operation: operation.type, key, repeats: latest.id });
		return results.get(latest.id) ?? Promise.resolve({ ok: true });
	}

	/** Remembers how the action turns out, for a repeat of it. */
	function remember(id: string, result: Promise<ActionResult>): Promise<ActionResult> {
		results.set(id, result);
		return result;
	}

	/** Replaces the Undo buttons of actions that have been undone by other means. */
	function withdrawUndo(ids: readonly string[], except: MsgHandle): void {
		for (const id of ids) {
			const handle = offeringUndo.get(id);
			offeringUndo.delete(id);
			if (handle !== undefined && handle !== except) {
				handle.update({ type: 'success', message: 'Undone.', action: null });
			}
		}
	}

	function add(operation: Operation, description: string): Queued {
		const [queued] = queue.add([{ operation, description }]);
		return queued;
	}

	/** Undoes the action, reporting how that goes on the announcement. */
	async function runUndo(actionMessenger: MsgHandle, id: string, texts: UndoTexts): Promise<void> {
		actionMessenger.update({ type: 'info', message: texts.start });
		const undone = queue.undo(id);
		if (undone.kind === 'unavailable') {
			actionMessenger.update({ type: 'error', message: 'This can no longer be undone.' });
			return;
		}
		const undoneIds = [id, ...undone.alsoUndone.map((one) => one.id)];
		const others = undone.alsoUndone.length === 0 ? '' : ` Also dropped: ${undone.alsoUndone.map((one) => one.description).join(', ')}.`;
		if (undone.reverses.length === 0) {
			withdrawUndo(undoneIds, actionMessenger);
			actionMessenger.update({ type: 'success', message: `Undone. Nothing was sent.${others}` });
			return;
		}
		const outcomes = await Promise.all(undone.reverses.map(async (reverse) => ({ reverse, outcome: await reverse.first })));
		for (const { reverse, outcome } of outcomes) {
			if (outcome.kind === 'failed') {
				actionMessenger.update({ type: 'error', message: texts.failed?.(reverse.operation) ?? (outcome.message || 'Undo failed.') });
				return;
			}
		}
		withdrawUndo(undoneIds, actionMessenger);
		const waiting = outcomes.flatMap(({ outcome }) => (outcome.kind === 'waiting' ? [outcome.why] : []));
		actionMessenger.update({
			type: 'success',
			message: (waiting.length > 0 ? `${texts.waiting} ${WHEN_SENT[waiting[0]]}` : texts.done) + others,
		});
	}

	/** An Undo button, if the action can still be undone. */
	function undoFor(actionMessenger: MsgHandle, id: string, texts: UndoTexts): AnnouncementAction | null {
		if (!queue.canUndo(id)) {
			return null;
		}
		offeringUndo.set(id, actionMessenger);
		return { label: 'Undo', onClick: () => runUndo(actionMessenger, id, texts) };
	}

	/** Ends the announcement of an action according to how it first turned out. */
	function conclude(actionMessenger: MsgHandle, id: string, outcome: FirstOutcome, operation: Operation, texts: ConcludingTexts): ActionResult {
		switch (outcome.kind) {
			case 'sent':
				actionMessenger.update({ type: 'success', message: texts.sent, action: texts.undoWhenSent ? undoFor(actionMessenger, id, undoTexts(operation)) : null });
				return { ok: true };
			case 'waiting':
				actionMessenger.update({ type: 'success', message: `${texts.waiting} ${WHEN_SENT[outcome.why]}`, action: undoFor(actionMessenger, id, undoTexts(operation)) });
				return { ok: true };
			case 'failed':
				actionMessenger.update({ type: 'error', message: outcome.message || texts.failed });
				return { ok: false, reason: 'request-failed' };
			case 'cancelled':
				actionMessenger.update({ type: 'success', message: 'Dropped before it was sent.' });
				return { ok: false, reason: 'cancelled' };
			case 'elsewhere':
				actionMessenger.update({ type: 'success', message: 'Another Nailbox tab took care of this.' });
				return { ok: true };
		}
	}

	/** Queues the action, and ends its announcement by how it first turns out. */
	function addAnnounced(actionMessenger: MsgHandle, operation: Operation, description: string, texts: ConcludingTexts): Promise<ActionResult> {
		const { id, first } = add(operation, description);
		return remember(id, first.then((outcome) => conclude(actionMessenger, id, outcome, operation, texts)));
	}

	/** Refuses an action that would take a thread out of sight, as what the user saw of it is unknown. */
	function reportUnknownSeen(actionMessenger: MsgHandle, threadId: string): ActionResult {
		console.error('Not sending a request: unknown which messages of the thread the user has seen', { threadId });
		actionMessenger.update({ type: 'error', message: `Nothing was changed: the messages of thread ${threadId} aren't loaded, so it can't be told what you've seen.` });
		return { ok: false, reason: 'unknown-seen-messages' };
	}

	function reportUnknownSeenBundle(actionMessenger: MsgHandle, bundleId: string): ActionResult {
		console.error('Not sending a request: unknown which messages of the bundle the user has seen', { bundleId });
		actionMessenger.update({ type: 'error', message: "Nothing was changed: the bundle's threads aren't loaded, so it can't be told what you've seen." });
		return { ok: false, reason: 'unknown-seen-messages' };
	}

	/** An action on one thread, announced from start to end. */
	async function runThreadAction({ threadId, startMessage, operation, description, ...texts }: ConcludingTexts & {
		threadId: string;
		startMessage: string;
		/** null if it needs what the user saw of the thread and that is unknown. */
		operation: Operation | null;
		description: string;
	}): Promise<ActionResult> {
		const repeated = operation === null ? null : repeatOf(operation);
		if (repeated !== null) {
			return repeated;
		}
		const actionMessenger = messengerGetter().info(startMessage);
		if (!threadId) {
			return reportMissingThreadId(actionMessenger);
		}
		if (operation === null) {
			return reportUnknownSeen(actionMessenger, threadId);
		}
		return addAnnounced(actionMessenger, operation, description, texts);
	}

	/** What the thread list shows of each of the bundle's members. */
	function seenInBundle(bundleId: string): SeenBundle {
		const mailbox = threadList.mailbox();
		const members = mailbox === null ? [] : bundleThreadIds(mailbox, bundleId);
		return new Map(members.flatMap((threadId) => {
			const seen = seenInMailbox(mailbox, threadId);
			return seen === null ? [] : [[threadId, seen] as const];
		}));
	}

	/**
	 * Takes the bundle's inbox members out of the inbox, showing them all gone
	 * at once; those the server skips or fails to change come back.
	 */
	function removeBundleFromInbox({ target, seen, startMessage, done, description, toOperation, offersUndo }: {
		target: Target & { readonly type: 'archiveBundle' | 'labelBundle' };
		seen: SeenBundle;
		startMessage: string;
		done: 'Archived' | 'Labeled';
		description: string;
		toOperation: (seenMessageIds: Record<string, [string, ...string[]]>, threadIds: string[]) => Operation;
		/** Whether Undo is offered once it is sent. */
		offersUndo: boolean;
	}): Promise<ActionResult> {
		// Before anything is announced: once the bundle is gone, so is what was seen of it.
		const repeated = repeatOf(target);
		if (repeated !== null) {
			return repeated;
		}
		const { bundleId } = target;
		const actionMessenger = messengerGetter().info(startMessage);
		if (!bundleId) {
			actionMessenger.update({ type: 'error', message: 'Missing bundle id.' });
			return Promise.resolve({ok: false, reason: 'missing-bundle-id'});
		}
		if (seen.size === 0) {
			return Promise.resolve(reportUnknownSeenBundle(actionMessenger, bundleId));
		}
		// Only those the user saw in the inbox: the server counts a listed thread
		// that is out of it as done, and Undo puts the done ones in the inbox.
		const mailbox = threadList.mailbox();
		const outside = mailbox === null ? new Set<string>() : threadIdsOutsideInbox(mailbox);
		const listed = [...seen].filter(([threadId]) => !outside.has(threadId));
		const operation = toOperation(
			Object.fromEntries(listed.map(([threadId, one]) => [threadId, [...one.messageIds]])),
			listed.map(([threadId]) => threadId),
		);
		const { id, first } = add(operation, `${description} of ${threadCount(listed.length)}`);
		return remember(id, first.then((outcome): ActionResult => {
			if (outcome.kind !== 'sent' || outcome.outcome.kind !== 'removed') {
				return conclude(actionMessenger, id, outcome, operation, {
					sent: `${done} ${threadCount(listed.length)}.`,
					waiting: `${done} ${threadCount(listed.length)}.`,
					failed: 'The request failed.',
					undoWhenSent: false,
				});
			}
			const { threadIds, failedThreadIds, retryableThreadIds, alreadyOutThreadIds } = outcome.outcome;
			const restorable = threadIds.length - alreadyOutThreadIds.length;
			const shortfall = bundleShortfall(outcome.outcome);
			const noneLeft = threadIds.length === 0 && shortfall !== '';
			const summary = noneLeft ? `Nothing was ${done.toLowerCase()}.` : `${done} ${threadCount(threadIds.length)}.`;
			actionMessenger.update({
				type: noneLeft || failedThreadIds.length > retryableThreadIds.length ? 'error' : 'success',
				message: shortfall === '' ? summary : `${summary} ${shortfall}`,
				action: offersUndo && restorable > 0 ? undoFor(actionMessenger, id, restoreBundleUndo(restorable)) : null,
			});
			return noneLeft ? {ok: false, reason: 'none-removed'} : {ok: true};
		}));
	}

	/** A bundle change that says nothing when it goes through as expected. */
	async function changeBundleQuietly(operation: Operation, description: string, waiting: string): Promise<ActionResult> {
		const { id, first } = add(operation, description);
		const outcome = await first;
		if (outcome.kind === 'failed') {
			messengerGetter().error(outcome.message);
			return { ok: false, reason: 'request-failed' };
		}
		if (outcome.kind === 'waiting') {
			return conclude(messengerGetter().info(waiting), id, outcome, operation, { sent: waiting, waiting, failed: '', undoWhenSent: false });
		}
		return { ok: true };
	}

	return {
		/** What the thread list shows of the thread now; null if it isn't loaded. */
		seenInList(threadId: string): SeenThread | null {
			return seenInMailbox(threadList.mailbox(), threadId);
		},
		seenInBundle,
		/** Undoes a change picked from the waiting ones, with an announcement of its own. */
		async undoWaiting(id: string, operation: Operation): Promise<void> {
			const texts = undoTexts(operation);
			await runUndo(messengerGetter().info(texts.start), id, texts);
		},
		async hideThread(threadId: string, value: HideUntilValue, seen: SeenThread | null): Promise<ActionResult> {
			return runThreadAction({
				threadId,
				startMessage: `Hiding thread ${threadId}.`,
				operation: seen === null ? null : { type: 'hide', threadId, value, seenThrough: seen.lastUpdated },
				description: `Hide ${named(threadId)}`,
				sent: `Successfully hid thread ${threadId}.`,
				waiting: 'Hidden.',
				failed: 'Failed to hide thread.',
				undoWhenSent: false,
			});
		},
		/** Hides the members that the user has seen; any others stay as they are. */
		async hideBundle(bundleId: string, value: HideUntilValue, seen: SeenBundle): Promise<ActionResult> {
			const repeated = repeatOf({ type: 'hideBundle', bundleId });
			if (repeated !== null) {
				return repeated;
			}
			const actionMessenger = messengerGetter().info(`Hiding bundle ${bundleId}.`);
			if (seen.size === 0) {
				return reportUnknownSeenBundle(actionMessenger, bundleId);
			}
			const seenThrough = Object.fromEntries([...seen].map(([threadId, one]) => [threadId, one.lastUpdated]));
			return addAnnounced(actionMessenger, { type: 'hideBundle', bundleId, value, seenThrough }, `Hide a bundle of ${threadCount(seen.size)}`, {
				sent: 'Bundle hidden.',
				waiting: 'Bundle hidden.',
				failed: 'Failed to hide bundle.',
				undoWhenSent: false,
			});
		},
		archiveThread(threadId: string, seen: SeenThread | null): Promise<ActionResult> {
			return runThreadAction({
				threadId,
				startMessage: `Archiving thread ${threadId}...`,
				operation: seen === null ? null : { type: 'archive', threadId, seen: [...seen.messageIds], captured: captureOne(threadId) },
				description: `Archive ${named(threadId)}`,
				sent: defaultSuccessMessage('archived', threadId),
				waiting: 'Archived.',
				failed: 'The request failed.',
				undoWhenSent: true,
			});
		},
		deleteThread(threadId: string, seen: SeenThread | null): Promise<ActionResult> {
			return runThreadAction({
				threadId,
				startMessage: `Deleting thread ${threadId}...`,
				operation: seen === null ? null : { type: 'trash', threadId, seen: [...seen.messageIds], captured: captureOne(threadId) },
				description: `Delete ${named(threadId)}`,
				sent: `Successfully deleted message ${threadId}`,
				waiting: 'Deleted.',
				failed: 'The request failed.',
				undoWhenSent: true,
			});
		},
		markThreadAsSpam(threadId: string, seen: SeenThread | null): Promise<ActionResult> {
			return runThreadAction({
				threadId,
				startMessage: `Reporting thread ${threadId} as spam...`,
				operation: seen === null ? null : { type: 'spam', threadId, seen: [...seen.messageIds], captured: captureOne(threadId) },
				description: `Report ${named(threadId)} as spam`,
				sent: `Successfully reported thread ${threadId} as spam.`,
				waiting: 'Reported as spam.',
				failed: 'The request failed.',
				undoWhenSent: true,
			});
		},
		archiveBundle(bundleId: string): Promise<ActionResult> {
			return removeBundleFromInbox({
				target: { type: 'archiveBundle', bundleId },
				seen: seenInBundle(bundleId),
				startMessage: `Archiving bundle ${bundleId}...`,
				done: 'Archived',
				description: 'Archive a bundle',
				toOperation: (seen, threadIds) => ({ type: 'archiveBundle', bundleId, seen, captured: capture(threadIds) }),
				offersUndo: true,
			});
		},
		/** seen is what the user saw of the bundle when they asked to label it. */
		labelBundle(bundleId: string, labelId: string, seen: SeenBundle): Promise<ActionResult> {
			return removeBundleFromInbox({
				target: { type: 'labelBundle', bundleId, labelId },
				seen,
				startMessage: `Labeling bundle ${bundleId}...`,
				done: 'Labeled',
				description: 'Label a bundle',
				toOperation: (seenMessageIds) => ({ type: 'labelBundle', bundleId, labelId, seen: seenMessageIds }),
				offersUndo: false,
			});
		},
		/** Stops the follow-up reminder for my latest message in the thread; Undo turns it back on. */
		markNoReplyNeeded({ threadId }: NoReplyNeededPayload): Promise<ActionResult> {
			const seen = seenInMailbox(threadList.mailbox(), threadId);
			return runThreadAction({
				threadId,
				startMessage: `Marking thread ${threadId} as needing no reply...`,
				operation: seen === null ? null : { type: 'noReplyNeeded', threadId, seen: [...seen.messageIds], captured: captureOne(threadId) },
				description: `No reply needed for ${named(threadId)}`,
				sent: `Stopped waiting for a reply in thread ${threadId}.`,
				waiting: 'Stopped waiting for a reply.',
				failed: 'The request failed.',
				undoWhenSent: true,
			});
		},
		/**
		 * Makes the replies to my latest message (e.g. an autoreply) stop
		 * counting, so the thread waits for a reply again; Undo makes them count.
		 * replyMessageIds are those of the replies the user was shown, and seen is
		 * all that they were shown.
		 */
		markNotARealReply(threadId: string, replyMessageIds: readonly string[], seen: SeenThread | null): Promise<ActionResult> {
			const held = captureOne(threadId);
			// The list only changes if it holds nothing the user wasn't shown.
			const captured = held === null ? null : { ...held, thread: { ...held.thread, messageIds: [...(seen?.messageIds ?? replyMessageIds)] } };
			return runThreadAction({
				threadId,
				startMessage: `Marking the reply in thread ${threadId} as not a real reply...`,
				operation: { type: 'notARealReply', threadId, replyMessageIds: [...replyMessageIds], captured },
				description: `Not a real reply in ${named(threadId)}`,
				sent: `Waiting for a real reply in thread ${threadId}.`,
				waiting: 'Waiting for a real reply.',
				failed: 'The request failed.',
				undoWhenSent: true,
			});
		},
		moveThreadToLabel(threadId: string, labelId: string, seen: SeenThread | null): Promise<ActionResult> {
			const captured = captureOne(threadId);
			const sawLabel = captured?.thread.labelIds.includes(labelId);
			return runThreadAction({
				threadId,
				startMessage: `Moving thread ${threadId} to label...`,
				operation: seen === null ? null : { type: 'move', threadId, labelId, seen: [...seen.messageIds], sawLabel, captured },
				description: `Move ${named(threadId)} to a label`,
				sent: `Successfully moved thread ${threadId} to label.`,
				waiting: 'Moved.',
				failed: 'The request failed.',
				undoWhenSent: true,
			});
		},
		async setStarred({ threadId, starred }: SetStarredPayload): Promise<ActionResult> {
			const seen = seenInMailbox(threadList.mailbox(), threadId);
			const messageIds: [string, ...string[]] | null = seen === null ? null : [...seen.messageIds];
			return runThreadAction({
				threadId,
				startMessage: `${starred ? 'Starring' : 'Unstarring'} thread ${threadId}...`,
				operation: !starred
					? { type: 'unstar', threadId, seen: messageIds }
					: messageIds === null ? null : { type: 'star', threadId, seen: messageIds },
				description: `${starred ? 'Star' : 'Unstar'} ${named(threadId)}`,
				sent: starred ? 'Thread starred.' : 'Thread unstarred.',
				waiting: starred ? 'Starred.' : 'Unstarred.',
				failed: `Failed to ${starred ? 'star' : 'unstar'} thread.`,
				undoWhenSent: false,
			});
		},
		createBundle(threadIds: string[]): Promise<ActionResult> {
			return changeBundleQuietly({ type: 'createBundle', bundleId: newBundleId(), threadIds: [...threadIds] }, `Bundle ${threadCount(threadIds.length)}`, 'Bundled.');
		},
		editBundle(bundleId: string, threadIds: string[], mergeBundleIds: string[]): Promise<ActionResult> {
			return changeBundleQuietly({ type: 'editBundle', bundleId, threadIds: [...threadIds], mergeBundleIds: [...mergeBundleIds] }, 'Change a bundle', 'Bundle changed.');
		},
		async ungroupBundle(bundleId: string): Promise<ActionResult> {
			const repeated = repeatOf({ type: 'ungroup', bundleId });
			if (repeated !== null) {
				return repeated;
			}
			const actionMessenger = messengerGetter().info(`Ungrouping bundle ${bundleId}...`);
			const mailbox = threadList.mailbox();
			const threadIds = mailbox === null ? [] : [...bundleThreadIds(mailbox, bundleId)];
			return addAnnounced(actionMessenger, { type: 'ungroup', bundleId, threadIds }, 'Ungroup a bundle', {
				sent: 'Bundle ungrouped.',
				waiting: 'Bundle ungrouped.',
				failed: 'Failed to ungroup bundle.',
				undoWhenSent: false,
			});
		},
		openLabelPicker({
			threadId,
			subject,
			setTitle,
			setThreadId,
			show,
		}: OpenLabelPickerOpts): boolean {
			if (!threadId) {
				messengerGetter().error('Missing thread id.');
				return false;
			}
			setTitle(subject || '');
			setThreadId(threadId);
			show();
			return false;
		},
		switchFromThreadViewerToLabelPicker({
			threadId,
			subject,
			hideThreadViewer,
			setTitle,
			setThreadId,
			show,
		}: SwitchToLabelPickerOpts): boolean {
			if (!threadId) {
				messengerGetter().error('Missing thread id.');
				return false;
			}
			hideThreadViewer();
			setTitle(subject || '');
			setThreadId(threadId);
			show();
			return false;
		},
	};
}
