import { AppApi, BundleRemovalResponse, HideUntilValue, JsonValue, Result } from "./api.js";
import type { Messenger, MsgHandle, AnnouncementAction } from "./messenger_shim.js";
import type { ThreadListStore } from "./thread_list_store.js";
import { asNotARealReply } from "../shared/follow_up.js";
import { bundleThreadIds, captureThreads, inboxBundleThreadIds, type CapturedThread, type InboxExit, type MailboxAction } from "../shared/mailbox_actions.js";
import { newBundleId } from "../shared/bundle_id.js";
import { seenInMailbox, type SeenBundle, type SeenThread } from "./seen_thread.js";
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
		/** null if the request needs what the user saw of the thread and that is unknown. */
		request: (() => Promise<Result<T>>) | null;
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
		if (request === null) {
			console.error('Not sending a request: unknown which messages of the thread the user has seen', { threadId, actions });
			actionMessenger.update({ type: 'error', message: `Nothing was changed: the messages of thread ${threadId} aren't loaded, so it can't be told what you've seen.` });
			return { ok: false, reason: 'unknown-seen-messages' };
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
			console.error('Not sending a request: unknown which messages of the bundle the user has seen', { bundleId });
			actionMessenger.update({ type: 'error', message: "Nothing was changed: the bundle's threads aren't loaded, so it can't be told what you've seen." });
			return {ok: false, reason: 'unknown-seen-messages'};
		}
		const mailbox = threadList.mailbox();
		const inboxThreadIds = (mailbox === null ? [] : inboxBundleThreadIds(mailbox, bundleId))
			.filter((threadId) => seen.has(threadId));
		const settles = threadList.begin(inboxThreadIds.map((threadId): MailboxAction => ({ type: 'leave-inbox', threadIds: [threadId], to })));
		const result = await attemptRequest(() => request(Object.fromEntries([...seen].map(([threadId, one]) => [threadId, one.messageIds]))));
		settles.forEach((settle, index) => settle(result.ok && result.value.threadIds.includes(inboxThreadIds[index])));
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

	/** A hide-until as of now, the moment the user chose it, having seen the thread through seenThrough. */
	function hiding(threadId: string, value: HideUntilValue, seenThrough: number | null): MailboxAction {
		const hideUntil = { ...value, hiddenOn: Date.now() };
		return { type: 'hide', threadIds: [threadId], hideUntil: seenThrough === null ? hideUntil : { ...hideUntil, seenThrough } };
	}

	return {
		/** What the thread list shows of the thread now; null if it isn't loaded. */
		seenInList(threadId: string): SeenThread | null {
			return seenInMailbox(threadList.mailbox(), threadId);
		},
		seenInBundle,
		/** seenThrough is the thread's lastUpdated as the user saw it, or null if unknown. */
		async hideThread(threadId: string, value: HideUntilValue, seenThrough: number | null): Promise<ActionResult> {
			const actionMessenger = messengerGetter().info(`Hiding thread ${threadId}.`);
			const result = await attemptRequest(() => threadList.run([hiding(threadId, value, seenThrough)], () => appApi.hideThread(threadId, value, seenThrough)));
			if (!result.ok) {
				actionMessenger.update({ type: 'error', message: result.error.message || 'Failed to hide thread.' });
				return { ok: false, reason: 'request-failed' };
			}
			actionMessenger.update({ type: 'success', message: `Successfully hid thread ${threadId}.` });
			return { ok: true };
		},
		async hideBundle(bundleId: string, value: HideUntilValue, seen: SeenBundle): Promise<ActionResult> {
			const actionMessenger = messengerGetter().info(`Hiding bundle ${bundleId}.`);
			const mailbox = threadList.mailbox();
			const members = mailbox === null ? [] : bundleThreadIds(mailbox, bundleId);
			const actions = members.map((threadId) => hiding(threadId, value, seen.get(threadId)?.lastUpdated ?? null));
			const seenThroughByThreadId = Object.fromEntries([...seen].map(([threadId, one]) => [threadId, one.lastUpdated]));
			const result = await attemptRequest(() => threadList.run(actions, () => appApi.hideBundle(bundleId, value, seenThroughByThreadId)));
			if (!result.ok) {
				actionMessenger.update({ type: 'error', message: result.error.message || 'Failed to hide bundle.' });
				return { ok: false, reason: 'request-failed' };
			}
			actionMessenger.update({ type: 'success', message: 'Bundle hidden.' });
			return { ok: true };
		},
		archiveThread(threadId: string, seen: SeenThread | null) {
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
		},
		deleteThread(threadId: string, seen: SeenThread | null) {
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
		},
		markThreadAsSpam(threadId: string, seen: SeenThread | null) {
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
		},
		archiveBundle(bundleId: string) {
			const seen = seenInBundle(bundleId);
			const captured = capture([...seen.keys()]);
			return removeBundleFromInbox({
				bundleId,
				seen,
				startMessage: `Archiving bundle ${bundleId}...`,
				done: 'Archived',
				to: { kind: 'archive' },
				request: (seenMessageIds) => appApi.archiveBundle(bundleId, seenMessageIds),
				makeUndo: (threadIds, actionMessenger) => ({
					label: 'Undo',
					onClick: async () => {
						await undoThreadList(threadIds, captured, actionMessenger, `Restoring ${threadIds.length} threads...`, `Restored ${threadIds.length} threads to inbox.`);
					},
				}),
			});
		},
		/** seen is what the user saw of the bundle when they asked to label it. */
		labelBundle(bundleId: string, labelId: string, seen: SeenBundle) {
			return removeBundleFromInbox({
				bundleId,
				seen,
				startMessage: `Labeling bundle ${bundleId}...`,
				done: 'Labeled',
				to: { kind: 'label', labelId },
				request: (seenMessageIds) => appApi.addLabelToBundle(bundleId, labelId, seenMessageIds),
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
		moveThreadToLabel(threadId: string, labelId: string, seen: SeenThread | null) {
			const captured = capture([threadId]);
			return runThreadAction({
				threadId,
				startMessage: `Moving thread ${threadId} to label...`,
				successMessage: `Successfully moved thread ${threadId} to label.`,
				actions: leavingInbox([threadId], { kind: 'label', labelId }),
				request: seen === null ? null : () => appApi.moveThreadToLabel(threadId, labelId, seen.messageIds),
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
