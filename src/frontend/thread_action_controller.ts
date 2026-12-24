import { AppApi, BundleRemovalResponse, HideUntilValue, isUnreachable, JsonValue, Result } from "./api.js";
import { NOTHING_CHANGED_OFFLINE, type RefuseWhileOffline } from "./connection.js";
import type { Messenger, MsgHandle, AnnouncementAction } from "./messenger_shim.js";
import type { ThreadListStore } from "./thread_list_store.js";
import { asNotARealReply, type FollowUp } from "../shared/follow_up.js";
import { bundleThreadIds, captureThreads, inboxBundleThreadIds, labelChangeFor, type CapturedThread, type InboxExit, type MailboxAction } from "../shared/mailbox_actions.js";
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

function reportFailedRequest(actionMessenger: MsgHandle, error: Error): ActionResult {
	actionMessenger.update({ type: 'error', message: error.message || 'The request failed.' });
	return {
		ok: false,
		reason: 'request-failed',
	};
}

/**
 * Runs a request that is expected to resolve to a Result, converting a rejected
 * promise (a network failure never reaches the Result path) into a failed
 * Result so callers have a single failure branch to handle.
 */
async function attemptRequest<T>(request: () => Promise<Result<T>>): Promise<Result<T>> {
	try {
		return await request();
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error : new Error(String(error)),
		};
	}
}

function defaultSuccessMessage(verb: string, threadId: string): string {
	return `Successfully ${verb} thread ${threadId}.`;
}

/** "1 was kept: a new message arrived." and the like; empty if all of them left. */
function bundleShortfall({ skippedThreadIds, failedThreadIds }: BundleRemovalResponse): string {
	const kept = skippedThreadIds.length === 1
		? ['1 was kept: a new message arrived.']
		: [`${skippedThreadIds.length} were kept: new messages arrived.`];
	return [
		...(skippedThreadIds.length > 0 ? kept : []),
		...(failedThreadIds.length > 0 ? [`${failedThreadIds.length} failed.`] : []),
	].join(' ');
}

function threadCount(count: number): string {
	return count === 1 ? '1 thread' : `${count} threads`;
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
	appApi,
	messengerGetter,
	threadList,
	refreshThreadList,
	forgetThreadData,
	isOffline,
	refuseWhileOffline,
}: {
	appApi: AppApi
	messengerGetter: () => Messenger;
	/** Shows each action's outcome at once, and reverts it if the request fails. */
	threadList: Pick<ThreadListStore, 'mailbox' | 'begin' | 'run'>;
	/** Refetches the list, after changes the server doesn't broadcast. */
	refreshThreadList: () => void;
	/** Drops the downloaded copy of a thread, after a change to it that adds no message. */
	forgetThreadData: (threadId: string) => void;
	isOffline: () => boolean;
	refuseWhileOffline: RefuseWhileOffline;
}) {
	/**
	 * The action, refused while offline before it can change anything. Every
	 * action of the controller is to be wrapped in this.
	 */
	function whenOnline<A extends unknown[]>(action: (...args: A) => Promise<ActionResult>): (...args: A) => Promise<ActionResult> {
		return (...args) => (refuseWhileOffline() ? Promise.resolve({ ok: false, reason: 'offline' }) : action(...args));
	}

	/** An Undo button that stays on offer for as long as Nailbox can't be reached. */
	function undoButton(actionMessenger: MsgHandle, undo: (again: AnnouncementAction) => Promise<void>): AnnouncementAction {
		const button: AnnouncementAction = {
			label: 'Undo',
			onClick: async () => {
				if (isOffline()) {
					actionMessenger.update({ type: 'error', message: NOTHING_CHANGED_OFFLINE, action: button });
					return;
				}
				await undo(button);
			},
		};
		return button;
	}

	function capture(threadIds: readonly string[]): CapturedThread[] {
		const mailbox = threadList.mailbox();
		return mailbox === null ? [] : captureThreads(mailbox, threadIds);
	}

	/** The action(s) that undo a thread leaving the inbox. */
	function restoring(captured: readonly CapturedThread[], removedLabelIds: readonly string[] = []): MailboxAction[] {
		return captured.length === 0 ? [] : [{ type: 'restore', threads: captured, removedLabelIds }];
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

	function settingFollowUp(captured: readonly CapturedThread[], followUpFor: (one: CapturedThread) => FollowUp): MailboxAction[] {
		return captured.map((one): MailboxAction => ({ type: 'set-follow-up', captured: one, followUp: followUpFor(one) }));
	}

	function leavingInbox(threadIds: readonly string[], to: InboxExit): MailboxAction[] {
		return [{ type: 'leave-inbox', threadIds, to }];
	}

	async function runThreadAction<T>({
		threadId,
		startMessage,
		successMessage,
		actions,
		request,
		undo,
		onChanged,
	}: {
		threadId: string;
		startMessage: string;
		successMessage: string;
		/** How the list changes, shown before the server answers. */
		actions: readonly MailboxAction[];
		/** null if the request needs what the user saw of the thread and that is unknown. */
		request: (() => Promise<Result<T>>) | null;
		/** Both functions get what the request returned. */
		undo: {
			actions: (value: T) => readonly MailboxAction[];
			request: (value: T) => Promise<Result<JsonValue>>;
			startMessage: string;
			successMessage: string;
		};
		/** Called once the server has made the change, and again once it has undone it. */
		onChanged?: () => void;
	}): Promise<ActionResult> {
		const actionMessenger = messengerGetter().info(startMessage);
		if (!threadId) {
			return reportMissingThreadId(actionMessenger);
		}
		if (request === null) {
			return reportUnknownSeen(actionMessenger, threadId);
		}
		const result = await threadList.run(actions, () => attemptRequest(request));
		if (!result.ok) {
			return reportFailedRequest(actionMessenger, result.error);
		}
		const undoAction = undoButton(actionMessenger, async (again) => {
			actionMessenger.update({ type: 'info', message: undo.startMessage });
			const undoResult = await threadList.run(undo.actions(result.value), () => attemptRequest(() => undo.request(result.value)));
			if (!undoResult.ok) {
				actionMessenger.update({
					type: 'error',
					message: undoResult.error.message || 'Undo failed.',
					action: isUnreachable(undoResult.error) ? again : null,
				});
			} else {
				actionMessenger.update({ type: 'success', message: undo.successMessage });
				onChanged?.();
			}
		});
		actionMessenger.update({ type: 'success', message: successMessage, action: undoAction });
		onChanged?.();
		return {
			ok: true,
		};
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
	async function removeBundleFromInbox({
		bundleId,
		seen,
		startMessage,
		done,
		to,
		request,
		makeUndo,
	}: {
		bundleId: string;
		seen: SeenBundle;
		startMessage: string;
		/** "Archived" or "Labeled". */
		done: string;
		to: InboxExit;
		request: (seenMessageIds: Record<string, SeenThread['messageIds']>) => Promise<Result<BundleRemovalResponse>>;
		/** Undoes it for the threads that left the inbox. */
		makeUndo?: (threadIds: string[], actionMessenger: MsgHandle) => AnnouncementAction;
	}): Promise<ActionResult> {
		const actionMessenger = messengerGetter().info(startMessage);
		if (!bundleId) {
			actionMessenger.update({ type: 'error', message: 'Missing bundle id.' });
			return {ok: false, reason: 'missing-bundle-id'};
		}
		if (seen.size === 0) {
			return reportUnknownSeenBundle(actionMessenger, bundleId);
		}
		const mailbox = threadList.mailbox();
		const inboxThreadIds = (mailbox === null ? [] : inboxBundleThreadIds(mailbox, bundleId))
			.filter((threadId) => seen.has(threadId));
		const settle = threadList.begin(inboxThreadIds.map((threadId): MailboxAction => ({ type: 'leave-inbox', threadIds: [threadId], to })));
		const result = await attemptRequest(() => request(Object.fromEntries([...seen].map(([threadId, one]) => [threadId, one.messageIds]))));
		settle((index) => result.ok && result.value.threadIds.includes(inboxThreadIds[index]));
		if (!result.ok) {
			return reportFailedRequest(actionMessenger, result.error);
		}
		const { threadIds, failedThreadIds } = result.value;
		const shortfall = bundleShortfall(result.value);
		const noneLeft = threadIds.length === 0 && shortfall !== '';
		const summary = noneLeft ? `Nothing was ${done.toLowerCase()}.` : `${done} ${threadCount(threadIds.length)}.`;
		actionMessenger.update({
			type: noneLeft || failedThreadIds.length > 0 ? 'error' : 'success',
			message: shortfall === '' ? summary : `${summary} ${shortfall}`,
			action: threadIds.length > 0 && makeUndo ? makeUndo(threadIds, actionMessenger) : null,
		});
		return noneLeft ? {ok: false, reason: 'none-removed'} : {ok: true};
	}

	/**
	 * Puts the threads back in the inbox one request at a time, showing them all
	 * back at once; those not restored after a failure go away again.
	 */
	async function undoThreadList(threadIds: string[], captured: readonly CapturedThread[], actionMessenger: MsgHandle, startMsg: string, doneMsg: string, again: AnnouncementAction): Promise<void> {
		actionMessenger.update({ type: 'info', message: startMsg });
		const settle = threadList.begin(threadIds.map((threadId): MailboxAction => ({
			type: 'restore',
			threads: captured.filter(({ thread }) => thread.threadId === threadId),
			removedLabelIds: [],
		})));
		for (const [index, threadId] of threadIds.entries()) {
			const r = await attemptRequest(() => appApi.unarchiveThread(threadId));
			if (!r.ok) {
				settle((other) => (other >= index ? false : undefined));
				actionMessenger.update({ type: 'error', message: `Undo failed for thread ${threadId}.`, action: isUnreachable(r.error) ? again : null });
				return;
			}
			settle((other) => (other === index ? true : undefined));
		}
		actionMessenger.update({ type: 'success', message: doneMsg });
	}

	/** Hides the threads as of now, the moment the user chose it, each seen through the given time. */
	function hiding(value: HideUntilValue, seenThroughByThreadId: Readonly<Record<string, number>>): MailboxAction[] {
		const hiddenOn = Date.now();
		return [{
			type: 'hide',
			hideUntils: Object.fromEntries(Object.entries(seenThroughByThreadId).map(([threadId, seenThrough]) => (
				[threadId, { ...value, hiddenOn, seenThrough }] as const
			))),
		}];
	}

	return {
		/** What the thread list shows of the thread now; null if it isn't loaded. */
		seenInList(threadId: string): SeenThread | null {
			return seenInMailbox(threadList.mailbox(), threadId);
		},
		seenInBundle,
		hideThread: whenOnline(async (threadId: string, value: HideUntilValue, seen: SeenThread | null): Promise<ActionResult> => {
			const actionMessenger = messengerGetter().info(`Hiding thread ${threadId}.`);
			if (seen === null) {
				return reportUnknownSeen(actionMessenger, threadId);
			}
			const seenThrough = seen.lastUpdated;
			const result = await attemptRequest(() => threadList.run(hiding(value, { [threadId]: seenThrough }), () => appApi.hideThread(threadId, value, seenThrough)));
			if (!result.ok) {
				actionMessenger.update({ type: 'error', message: result.error.message || 'Failed to hide thread.' });
				return { ok: false, reason: 'request-failed' };
			}
			actionMessenger.update({ type: 'success', message: `Successfully hid thread ${threadId}.` });
			return { ok: true };
		}),
		/** Hides the members that the user has seen; any others stay as they are. */
		hideBundle: whenOnline(async (bundleId: string, value: HideUntilValue, seen: SeenBundle): Promise<ActionResult> => {
			const actionMessenger = messengerGetter().info(`Hiding bundle ${bundleId}.`);
			if (seen.size === 0) {
				return reportUnknownSeenBundle(actionMessenger, bundleId);
			}
			const seenThroughByThreadId = Object.fromEntries([...seen].map(([threadId, one]) => [threadId, one.lastUpdated]));
			const result = await attemptRequest(() => threadList.run(hiding(value, seenThroughByThreadId), () => appApi.hideBundle(bundleId, value, seenThroughByThreadId)));
			if (!result.ok) {
				actionMessenger.update({ type: 'error', message: result.error.message || 'Failed to hide bundle.' });
				return { ok: false, reason: 'request-failed' };
			}
			actionMessenger.update({ type: 'success', message: 'Bundle hidden.' });
			return { ok: true };
		}),
		archiveThread: whenOnline((threadId: string, seen: SeenThread | null) => {
			const captured = capture([threadId]);
			return runThreadAction({
				threadId,
				startMessage: `Archiving thread ${threadId}...`,
				successMessage: defaultSuccessMessage('archived', threadId),
				actions: leavingInbox([threadId], { kind: 'archive' }),
				request: seen === null ? null : () => appApi.archiveThread(threadId, seen.messageIds),
				undo: {
					actions: () => restoring(captured),
					request: () => appApi.unarchiveThread(threadId),
					startMessage: `Restoring thread ${threadId}...`,
					successMessage: `Restored thread ${threadId} to inbox.`,
				},
			});
		}),
		deleteThread: whenOnline((threadId: string, seen: SeenThread | null) => {
			const captured = capture([threadId]);
			return runThreadAction({
				threadId,
				startMessage: `Deleting thread ${threadId}...`,
				successMessage: `Successfully deleted message ${threadId}`,
				actions: leavingInbox([threadId], { kind: 'trash' }),
				request: seen === null ? null : () => appApi.deleteThread(threadId, seen.messageIds),
				undo: {
					actions: () => restoring(captured),
					request: () => appApi.untrashThread(threadId),
					startMessage: `Restoring thread ${threadId}...`,
					successMessage: `Restored thread ${threadId} to inbox.`,
				},
			});
		}),
		markThreadAsSpam: whenOnline((threadId: string, seen: SeenThread | null) => {
			const captured = capture([threadId]);
			return runThreadAction({
				threadId,
				startMessage: `Reporting thread ${threadId} as spam...`,
				successMessage: `Successfully reported thread ${threadId} as spam.`,
				actions: leavingInbox([threadId], { kind: 'spam' }),
				request: seen === null ? null : () => appApi.markThreadAsSpam(threadId, seen.messageIds),
				undo: {
					actions: () => restoring(captured),
					request: () => appApi.unspamThread(threadId),
					startMessage: `Removing spam report for thread ${threadId}...`,
					successMessage: `Removed spam report for thread ${threadId}.`,
				},
			});
		}),
		archiveBundle: whenOnline((bundleId: string) => {
			const seen = seenInBundle(bundleId);
			const captured = capture([...seen.keys()]);
			return removeBundleFromInbox({
				bundleId,
				seen,
				startMessage: `Archiving bundle ${bundleId}...`,
				done: 'Archived',
				to: { kind: 'archive' },
				request: (seenMessageIds) => appApi.archiveBundle(bundleId, seenMessageIds),
				makeUndo: (threadIds, actionMessenger) => undoButton(actionMessenger, async (again) => {
					await undoThreadList(threadIds, captured, actionMessenger, `Restoring ${threadIds.length} threads...`, `Restored ${threadIds.length} threads to inbox.`, again);
				}),
			});
		}),
		/** seen is what the user saw of the bundle when they asked to label it. */
		labelBundle: whenOnline((bundleId: string, labelId: string, seen: SeenBundle) => {
			return removeBundleFromInbox({
				bundleId,
				seen,
				startMessage: `Labeling bundle ${bundleId}...`,
				done: 'Labeled',
				to: { kind: 'label', labelId },
				request: (seenMessageIds) => appApi.addLabelToBundle(bundleId, labelId, seenMessageIds),
			});
		}),
		/** Stops the follow-up reminder for my latest message in the thread; Undo turns it back on. */
		markNoReplyNeeded: whenOnline(({ threadId }: NoReplyNeededPayload) => {
			const captured = capture([threadId]);
			return runThreadAction({
				threadId,
				startMessage: `Marking thread ${threadId} as needing no reply...`,
				successMessage: `Stopped waiting for a reply in thread ${threadId}.`,
				actions: settingFollowUp(captured, () => ({ kind: 'untracked' })),
				request: () => appApi.markNoReplyNeeded(threadId),
				undo: {
					actions: () => settingFollowUp(captured, (one) => one.thread.followUp),
					request: () => appApi.unmarkNoReplyNeeded(threadId),
					startMessage: `Waiting for a reply in thread ${threadId} again...`,
					successMessage: `Waiting for a reply in thread ${threadId} again.`,
				},
			});
		}),
		/**
		 * Makes the replies to my latest message (e.g. an autoreply) stop
		 * counting, so the thread waits for a reply again; Undo makes them count.
		 */
		markNotARealReply: whenOnline((threadId: string) => {
			const captured = capture([threadId]);
			return runThreadAction({
				threadId,
				startMessage: `Marking the reply in thread ${threadId} as not a real reply...`,
				successMessage: `Waiting for a real reply in thread ${threadId}.`,
				actions: settingFollowUp(captured, (one) => asNotARealReply(one.thread.followUp)),
				request: () => appApi.markNotARealReply(threadId),
				undo: {
					actions: () => settingFollowUp(captured, (one) => one.thread.followUp),
					request: ({ messageIds }) => appApi.unmarkNotARealReply(threadId, messageIds),
					startMessage: `Counting the reply in thread ${threadId} again...`,
					successMessage: `The reply in thread ${threadId} counts again.`,
				},
				onChanged: () => forgetThreadData(threadId),
			});
		}),
		moveThreadToLabel: whenOnline((threadId: string, labelId: string, seen: SeenThread | null) => {
			const captured = capture([threadId]);
			const to: InboxExit = { kind: 'label', labelId };
			return runThreadAction({
				threadId,
				startMessage: `Moving thread ${threadId} to label...`,
				successMessage: `Successfully moved thread ${threadId} to label.`,
				actions: leavingInbox([threadId], to),
				request: seen === null ? null : () => appApi.moveThreadToLabel(threadId, labelId, seen.messageIds),
				undo: {
					// The server's undo takes off what the move added, and leaves it
					// read: what the move removed, apart from INBOX, stays removed.
					actions: (move) => restoring(captured, [...move.addedLabelIds, ...labelChangeFor(to).removed.filter((id) => id !== 'INBOX')]),
					request: (move) => appApi.unmoveThread(threadId, move),
					startMessage: `Moving thread ${threadId} back to inbox...`,
					successMessage: `Moved thread ${threadId} back to inbox.`,
				},
			});
		}),
		setStarred: whenOnline(async ({ threadId, starred }: SetStarredPayload): Promise<ActionResult> => {
			const actionMessenger = messengerGetter().info(`${starred ? 'Starring' : 'Unstarring'} thread ${threadId}...`);
			const result = await attemptRequest(() => threadList.run(
				[{ type: 'set-starred', threadId, starred }],
				() => (starred ? appApi.starThread(threadId) : appApi.unstarThread(threadId)),
			));
			if (!result.ok) {
				actionMessenger.update({ type: 'error', message: result.error.message || `Failed to ${starred ? 'star' : 'unstar'} thread.` });
				return { ok: false, reason: 'request-failed' };
			}
			// The server only broadcasts when the cached copy changed, so refresh regardless.
			refreshThreadList();
			actionMessenger.update({ type: 'success', message: starred ? 'Thread starred.' : 'Thread unstarred.' });
			return { ok: true };
		}),
		createBundle: whenOnline(async (threadIds: string[]): Promise<ActionResult> => {
			const bundleId = newBundleId();
			const result = await attemptRequest(() => threadList.run(
				[{ type: 'create-bundle', bundle: { bundleId, threadIds, createdAt: Date.now() } }],
				() => appApi.createBundle(bundleId, threadIds),
			));
			if (!result.ok) {
				messengerGetter().error(result.error.message);
				return { ok: false, reason: 'request-failed' };
			}
			refreshThreadList();
			return { ok: true };
		}),
		editBundle: whenOnline(async (bundleId: string, threadIds: string[], mergeBundleIds: string[]): Promise<ActionResult> => {
			const result = await attemptRequest(() => threadList.run(
				[{ type: 'update-bundle', bundleId, threadIds, mergeBundleIds }],
				() => appApi.updateBundle(bundleId, threadIds, mergeBundleIds),
			));
			if (!result.ok) {
				messengerGetter().error(result.error.message);
				return { ok: false, reason: 'request-failed' };
			}
			refreshThreadList();
			return { ok: true };
		}),
		ungroupBundle: whenOnline(async (bundleId: string): Promise<ActionResult> => {
			const actionMessenger = messengerGetter().info(`Ungrouping bundle ${bundleId}...`);
			const result = await attemptRequest(() => threadList.run([{ type: 'delete-bundle', bundleId }], () => appApi.deleteBundle(bundleId)));
			if (!result.ok) {
				actionMessenger.update({ type: 'error', message: result.error.message || 'Failed to ungroup bundle.' });
				return { ok: false, reason: 'request-failed' };
			}
			refreshThreadList();
			actionMessenger.update({ type: 'success', message: 'Bundle ungrouped.' });
			return { ok: true };
		}),
		openLabelPicker({
			threadId,
			subject,
			setTitle,
			setThreadId,
			show,
		}: OpenLabelPickerOpts): boolean {
			if (refuseWhileOffline()) {
				return false;
			}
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
			if (refuseWhileOffline()) {
				return false;
			}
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
