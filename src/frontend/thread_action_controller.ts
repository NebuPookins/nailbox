import { AppApi, JsonValue, Result } from "./api.js";
import type { Messenger, MsgHandle, AnnouncementAction } from "./messenger_shim.js";
import type { ThreadListStore } from "./thread_list_store.js";
import { asNotARealReply } from "../shared/follow_up.js";
import { captureThreads, inboxBundleThreadIds, type CapturedThread, type InboxExit, type MailboxAction } from "../shared/mailbox_actions.js";
import { newBundleId } from "../shared/bundle_id.js";
import type { NoReplyNeededPayload } from "./thread_grouping.js";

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
}: {
	appApi: AppApi
	messengerGetter: () => Messenger;
	/** Shows each action's outcome at once, and reverts it if the request fails. */
	threadList: Pick<ThreadListStore, 'mailbox' | 'begin' | 'run'>;
}) {
	function capture(threadIds: readonly string[]): CapturedThread[] {
		const mailbox = threadList.mailbox();
		return mailbox === null ? [] : captureThreads(mailbox, threadIds);
	}

	/** The action(s) that undo a thread leaving the inbox. */
	function restoring(captured: readonly CapturedThread[], removedLabelIds: readonly string[] = []): MailboxAction[] {
		return captured.length === 0 ? [] : [{ type: 'restore', threads: captured, removedLabelIds }];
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
	}: {
		threadId: string;
		startMessage: string;
		successMessage: string;
		/** How the list changes, shown before the server answers. */
		actions: readonly MailboxAction[];
		request: () => Promise<Result<T>>;
		/** Both functions get what the request returned. */
		undo: {
			actions: (value: T) => readonly MailboxAction[];
			request: (value: T) => Promise<Result<JsonValue>>;
			startMessage: string;
			successMessage: string;
		};
	}): Promise<ActionResult> {
		const actionMessenger = messengerGetter().info(startMessage);
		if (!threadId) {
			return reportMissingThreadId(actionMessenger);
		}
		const result = await threadList.run(actions, () => attemptRequest(request));
		if (!result.ok) {
			return reportFailedRequest(actionMessenger, result.error);
		}
		const undoAction: AnnouncementAction = {
			label: 'Undo',
			onClick: async () => {
				actionMessenger.update({ type: 'info', message: undo.startMessage });
				const undoResult = await threadList.run(undo.actions(result.value), () => attemptRequest(() => undo.request(result.value)));
				if (!undoResult.ok) {
					actionMessenger.update({ type: 'error', message: undoResult.error.message || 'Undo failed.' });
				} else {
					actionMessenger.update({ type: 'success', message: undo.successMessage });
				}
			},
		};
		actionMessenger.update({ type: 'success', message: successMessage, action: undoAction });
		return {
			ok: true,
		};
	}

	async function runBundleAction({
		bundleId,
		startMessage,
		successMessage,
		request,
		makeUndo,
	}: {
		bundleId: string;
		startMessage: string;
		successMessage: string;
		/** Must not reject; failures are reported through the Result. */
		request: () => Promise<Result<JsonValue>>;
		/** Builds the undo action from the successful result, if undo is available. */
		makeUndo?: (result: Result<JsonValue>, actionMessenger: MsgHandle) => AnnouncementAction | null;
	}): Promise<ActionResult> {
		const actionMessenger = messengerGetter().info(startMessage);
		if (!bundleId) {
			actionMessenger.update({ type: 'error', message: 'Missing bundle id.' });
			return {ok: false, reason: 'missing-bundle-id'};
		}
		const result = await request();
		if (!result.ok) {
			return reportFailedRequest(actionMessenger, result.error);
		}
		const undoAction = makeUndo ? makeUndo(result, actionMessenger) : null;
		actionMessenger.update({ type: 'success', message: successMessage, action: undoAction });
		return {ok: true};
	}

	function extractThreadIds(result: Result<JsonValue>): string[] {
		if (!result.ok) return [];
		const v = result.value as {threadIds?: unknown};
		return Array.isArray(v.threadIds) ? v.threadIds.filter((id): id is string => typeof id === 'string') : [];
	}

	/**
	 * Puts the threads back in the inbox one request at a time, showing them all
	 * back at once; those not restored after a failure go away again.
	 */
	async function undoThreadList(threadIds: string[], captured: readonly CapturedThread[], actionMessenger: MsgHandle, startMsg: string, doneMsg: string): Promise<void> {
		actionMessenger.update({ type: 'info', message: startMsg });
		const settles = threadList.begin(threadIds.map((threadId): MailboxAction => ({
			type: 'restore',
			threads: captured.filter(({ thread }) => thread.threadId === threadId),
			removedLabelIds: [],
		})));
		for (const [index, threadId] of threadIds.entries()) {
			const r = await attemptRequest(() => appApi.unarchiveThread(threadId));
			if (!r.ok) {
				settles.slice(index).forEach((settle) => settle(false));
				actionMessenger.update({ type: 'error', message: `Undo failed for thread ${threadId}.` });
				return;
			}
			settles[index](true);
		}
		actionMessenger.update({ type: 'success', message: doneMsg });
	}

	return {
		archiveThread(threadId: string) {
			const captured = capture([threadId]);
			return runThreadAction({
				threadId,
				startMessage: `Archiving thread ${threadId}...`,
				successMessage: defaultSuccessMessage('archived', threadId),
				actions: leavingInbox([threadId], { kind: 'archive' }),
				request: () => appApi.archiveThread(threadId),
				undo: {
					actions: () => restoring(captured),
					request: () => appApi.unarchiveThread(threadId),
					startMessage: `Restoring thread ${threadId}...`,
					successMessage: `Restored thread ${threadId} to inbox.`,
				},
			});
		},
		deleteThread(threadId: string) {
			const captured = capture([threadId]);
			return runThreadAction({
				threadId,
				startMessage: `Deleting thread ${threadId}...`,
				successMessage: `Successfully deleted message ${threadId}`,
				actions: leavingInbox([threadId], { kind: 'trash' }),
				request: () => appApi.deleteThread(threadId),
				undo: {
					actions: () => restoring(captured),
					request: () => appApi.untrashThread(threadId),
					startMessage: `Restoring thread ${threadId}...`,
					successMessage: `Restored thread ${threadId} to inbox.`,
				},
			});
		},
		markThreadAsSpam(threadId: string) {
			const captured = capture([threadId]);
			return runThreadAction({
				threadId,
				startMessage: `Reporting thread ${threadId} as spam...`,
				successMessage: `Successfully reported thread ${threadId} as spam.`,
				actions: leavingInbox([threadId], { kind: 'spam' }),
				request: () => appApi.markThreadAsSpam(threadId),
				undo: {
					actions: () => restoring(captured),
					request: () => appApi.unspamThread(threadId),
					startMessage: `Removing spam report for thread ${threadId}...`,
					successMessage: `Removed spam report for thread ${threadId}.`,
				},
			});
		},
		archiveBundle(bundleId: string) {
			const mailbox = threadList.mailbox();
			const inboxThreadIds = mailbox === null ? [] : inboxBundleThreadIds(mailbox, bundleId);
			const captured = capture(inboxThreadIds);
			return runBundleAction({
				bundleId,
				startMessage: `Archiving bundle ${bundleId}...`,
				successMessage: `Successfully archived bundle.`,
				request: () => threadList.run(leavingInbox(inboxThreadIds, { kind: 'archive' }), () => attemptRequest(() => appApi.archiveBundle(bundleId))),
				makeUndo: (result, actionMessenger) => {
					const threadIds = extractThreadIds(result);
					if (threadIds.length === 0) return null;
					return {
						label: 'Undo',
						onClick: async () => {
							await undoThreadList(threadIds, captured, actionMessenger, `Restoring ${threadIds.length} threads...`, `Restored ${threadIds.length} threads to inbox.`);
						},
					};
				},
			});
		},
		deleteBundle(bundleId: string) {
			return runBundleAction({
				bundleId,
				startMessage: `Ungrouping bundle ${bundleId}...`,
				successMessage: `Bundle ungrouped.`,
				request: () => threadList.run([{ type: 'delete-bundle', bundleId }], () => attemptRequest(() => appApi.deleteBundle(bundleId))),
				makeUndo: (result, actionMessenger) => {
					const threadIds = extractThreadIds(result);
					if (threadIds.length === 0) return null;
					return {
						label: 'Undo',
						onClick: async () => {
							actionMessenger.update({ type: 'info', message: `Regrouping ${threadIds.length} threads...` });
							const newId = newBundleId((bytes) => crypto.getRandomValues(bytes));
							const r = await threadList.run(
								[{ type: 'create-bundle', bundle: { bundleId: newId, threadIds, createdAt: Date.now() } }],
								() => attemptRequest(() => appApi.createBundle(newId, threadIds)),
							);
							if (!r.ok) {
								actionMessenger.update({ type: 'error', message: 'Failed to regroup bundle.' });
							} else {
								actionMessenger.update({ type: 'success', message: 'Bundle regrouped.' });
							}
						},
					};
				},
			});
		},
		/** Stops the follow-up reminder for my latest message in the thread; Undo turns it back on. */
		markNoReplyNeeded({ threadId }: NoReplyNeededPayload) {
			const captured = capture([threadId]);
			return runThreadAction({
				threadId,
				startMessage: `Marking thread ${threadId} as needing no reply...`,
				successMessage: `Stopped waiting for a reply in thread ${threadId}.`,
				actions: captured.map((one): MailboxAction => ({ type: 'set-follow-up', captured: one, followUp: { kind: 'untracked' } })),
				request: () => appApi.markNoReplyNeeded(threadId),
				undo: {
					actions: () => captured.map((one): MailboxAction => ({ type: 'set-follow-up', captured: one, followUp: one.thread.followUp })),
					request: () => appApi.unmarkNoReplyNeeded(threadId),
					startMessage: `Waiting for a reply in thread ${threadId} again...`,
					successMessage: `Waiting for a reply in thread ${threadId} again.`,
				},
			});
		},
		/**
		 * Makes the replies to my latest message (e.g. an autoreply) stop
		 * counting, so the thread waits for a reply again; Undo makes them count.
		 */
		markNotARealReply(threadId: string) {
			const captured = capture([threadId]);
			return runThreadAction({
				threadId,
				startMessage: `Marking the reply in thread ${threadId} as not a real reply...`,
				successMessage: `Waiting for a real reply in thread ${threadId}.`,
				actions: captured.map((one): MailboxAction => ({ type: 'set-follow-up', captured: one, followUp: asNotARealReply(one.thread.followUp) })),
				request: () => appApi.markNotARealReply(threadId),
				undo: {
					actions: () => captured.map((one): MailboxAction => ({ type: 'set-follow-up', captured: one, followUp: one.thread.followUp })),
					request: ({ messageIds }) => appApi.unmarkNotARealReply(threadId, messageIds),
					startMessage: `Counting the reply in thread ${threadId} again...`,
					successMessage: `The reply in thread ${threadId} counts again.`,
				},
			});
		},
		moveThreadToLabel(threadId: string, labelId: string) {
			const captured = capture([threadId]);
			return runThreadAction({
				threadId,
				startMessage: `Moving thread ${threadId} to label...`,
				successMessage: `Successfully moved thread ${threadId} to label.`,
				actions: leavingInbox([threadId], { kind: 'label', labelId }),
				request: () => appApi.moveThreadToLabel(threadId, labelId),
				undo: {
					// The move also marked it read, which the server's undo leaves so.
					actions: (move) => restoring(captured, [...move.addedLabelIds, 'UNREAD']),
					request: (move) => appApi.unmoveThread(threadId, move),
					startMessage: `Moving thread ${threadId} back to inbox...`,
					successMessage: `Moved thread ${threadId} back to inbox.`,
				},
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
