import { shownThreadOf, type ShownThread } from './thread_view_update.js';
import type { ThreadDataStore } from './thread_data_store.js';
import type { PersonDto } from '../shared/types/thread.js';
import type { ThreadOpenPayload } from './thread_grouping.js';
import type { SeenThread } from './seen_thread.js';
import type { Result, ThreadDataResponse } from './api.js';
import { NOT_SAVED_OFFLINE, OfflineError, REPLY_NOT_SENT_OFFLINE, type RefuseWhileOffline } from './connection.js';
import type { Messenger, MsgHandle } from './messenger_shim.js';

interface OpenThreadOptions extends Partial<ThreadOpenPayload> {
	threadId: string;
	setThreadId(id: string): void;
	setTitle(title: string): void;
	setSenders(people: PersonDto[]): void;
	setReceivers(people: PersonDto[]): void;
	setThreadsLoadingText(text: string): void;
	showLoading(): void;
	showModal(): void;
	getCurrentThreadId(): string | null;
	hideLoading(): void;
	/** Displays the loaded thread. */
	showThread(shown: ShownThread): void;
	/** Brings the shown thread up to date with a newer download of it. */
	applyThreadData(data: ThreadDataResponse): void;
}

interface ReplyAllOptions {
	threadId: string | null;
	emailAddress?: string | null;
	body?: string;
	inReplyTo?: string | null;
	clearReply(): void;
	hideModal(): void;
}

interface DownloadAttachmentOptions {
	messageId: string;
	attachmentId: string;
	attachmentName: string;
	saveAttachment(blob: Blob, name: string): void;
}

interface ThreadWithModal {
	threadId: string | null;
	hideModal(): void;
}

/** For an action that takes the open thread out of sight. */
interface SeenThreadWithModal extends ThreadWithModal {
	/** What the viewer shows of the thread; null until it shows a message. */
	seen: SeenThread | null;
}

interface ShowLaterPickerOptions {
	threadId?: string | null;
	subject?: string;
	seen: SeenThread | null;
	hideModal(): void;
	openLaterPicker(threadId: string, subject: string, seen: SeenThread | null): void;
}

interface ShowLabelPickerOptions {
	openLabelPicker(): void;
}

interface ViewOnGmailOptions {
	threadId?: string | null;
	openWindow(url: string, target: string): void;
}

interface HandleKeydownOptions {
	event: KeyboardEvent;
	hideModal(): void;
	isReplyFocused(): boolean;
	threadId: string | null;
	seen: SeenThread | null;
	/** Delete is only offered for threads in the inbox, as its Undo puts the thread back there. */
	inInbox: boolean;
}

interface ThreadActionController {
	deleteThread(threadId: string, seen: SeenThread | null): Promise<{ ok: boolean; reason?: string } | undefined>;
	archiveThread(threadId: string, seen: SeenThread | null): Promise<{ ok: boolean; reason?: string } | undefined>;
	markThreadAsSpam(threadId: string, seen: SeenThread | null): Promise<{ ok: boolean; reason?: string } | undefined>;
	markNotARealReply(threadId: string, replyMessageIds: readonly string[], seen: SeenThread | null): Promise<{ ok: boolean; reason?: string } | undefined>;
}

import { type Rfc2822Payload } from './api.js';

interface AppApi {
	buildRfc2822(payload: Rfc2822Payload): Promise<Result<string>>;
	sendMessage(payload: { threadId: string; raw: string }): Promise<Result<{id?: string}>>;
	getAttachment(messageId: string, attachmentId: string): Promise<Result<{data: string}>>;
}

export function normalizeBase64AttachmentData(data: string): string {
	return data.replace(/[-_]/g, function(char) {
		return char === '-' ? '+' : '/';
	});
}

export function createBlobFromBase64Data(b64Data: string): Blob {
	var sliceSize = 512;
	var byteCharacters = atob(b64Data);
	var byteArrays = [];
	for (var offset = 0; offset < byteCharacters.length; offset += sliceSize) {
		var slice = byteCharacters.slice(offset, offset + sliceSize);
		var byteNumbers = new Array(slice.length);
		for (var i = 0; i < slice.length; i++) {
			byteNumbers[i] = slice.charCodeAt(i);
		}
		byteArrays.push(new Uint8Array(byteNumbers));
	}
	return new Blob(byteArrays);
}

export function createThreadViewerController({
	appApi,
	getThreadData,
	threadData,
	messengerGetter,
	threadActionController,
	isOffline,
	refuseWhileOffline,
}: {
	appApi: AppApi;
	getThreadData(threadId: string, messenger: MsgHandle): Promise<Result<ThreadDataResponse>>;
	threadData: Pick<ThreadDataStore, 'held' | 'readSaved' | 'refresh' | 'watch' | 'unwatch'>;
	messengerGetter(): Messenger;
	threadActionController: ThreadActionController;
	isOffline(): boolean;
	refuseWhileOffline: RefuseWhileOffline;
}) {
	// Guards against a double-click sending the same reply twice.
	let replyInFlight = false;
	// So that an earlier opening, even of the same thread, can't redraw a later one.
	let openCount = 0;

	/** Keeps the shown thread up to date until the next opening, which unwatches it. */
	function follow(options: OpenThreadOptions, data: ThreadDataResponse): void {
		threadData.watch(options.threadId, data.messages.map((message) => message.messageId), function(fresh) {
			if (options.getCurrentThreadId() === options.threadId) {
				options.applyThreadData(fresh);
			}
		});
	}

	/** Shows a copy that was already downloaded, then checks it with the server. */
	function showDownloaded(options: OpenThreadOptions, data: ThreadDataResponse, showModal: () => void): void {
		try {
			// The row reflects the user's own pending changes, which the copy may predate.
			options.showThread({ ...shownThreadOf(data), inInbox: options.inInbox ?? data.inInbox });
			showModal();
			follow(options, data);
			threadData.refresh(options.threadId);
		} catch (error) {
			console.error('Failed to show a downloaded thread', { threadId: options.threadId }, error);
			showError(error);
		}
	}

	async function sendReply(options: ReplyAllOptions): Promise<Result<{ messageId: string }>> {
		var threadId = options.threadId;
		if (!threadId || !options.emailAddress) {
			return {
				ok: false,
				error: new Error('Missing thread id or authenticated email address.'),
			};
		}
		//TODO: We currently buildRfc2822 and sendMessage separately, which results in two round-trips to the server. We should consider combining these into a single API method.
		const rfcResult = await appApi.buildRfc2822({
			myEmail: options.emailAddress,
			threadId: threadId,
			body: options.body,
			inReplyTo: options.inReplyTo,
		});
		if (!rfcResult.ok) {
			return {
				ok: false,
				error: rfcResult.error,
			};
		}
		const base64EncodedEmail = rfcResult.value;
		const sendResult = await appApi.sendMessage({
			threadId: threadId,
			raw: base64EncodedEmail,
		});
		if (!sendResult.ok) {
			return {
				ok: false,
				error: sendResult.error,
			};
		}
		const resp = sendResult.value;
		options.clearReply();
		options.hideModal();
		return {
			ok: true,
			value: {
				messageId: resp.id ?? '',
			},
		};
	}

	function showError(error: unknown): void {
		messengerGetter().error(error instanceof Error ? error.message : String(error));
	}
	/**
	 * Builds a thread-viewer action that runs `action` against the currently open
	 * thread, closing the viewer unless `keepOpen`.
	 */
	function runCurrentThreadAction<O extends ThreadWithModal>(
		action: (options: O) => Promise<{ ok: boolean; reason?: string } | undefined>,
		failureReason: string,
		keepOpen: (options: O) => boolean = () => false,
	) {
		return async function(options: O) {
			try {
				// The action removes the row right away, so close the modal now rather than after the
				// server responds; a failure brings the row back and is reported through the messenger.
				const pending = action(options);
				if (!keepOpen(options)) {
					options.hideModal();
				}
				return await pending;
			} catch (error) {
				showError(error);
				return {
					ok: false,
					reason: failureReason,
				};
			}
		};
	}

	/** Such an action, which takes the thread out of the inbox. */
	function runLeaveInboxAction(
		action: (threadId: string, seen: SeenThread | null) => Promise<{ ok: boolean; reason?: string } | undefined>,
		failureReason: string,
	) {
		return runCurrentThreadAction<SeenThreadWithModal>(
			({ threadId, seen }) => action(threadId ?? '', seen),
			failureReason,
			// Nothing is sent before a message is shown, so the viewer stays for another try.
			({ seen }) => seen === null,
		);
	}
	return {
		async openThread(options: OpenThreadOptions) {
			var threadId = options.threadId;
			const openNumber = ++openCount;
			threadData.unwatch();
			options.setThreadId(threadId);
			options.setTitle(options.subject || '');
			options.setSenders(options.senders || []);
			options.setReceivers(options.receivers || []);
			options.setThreadsLoadingText(options.snippet || '');
			const held = threadData.held(threadId);
			if (held !== null) {
				showDownloaded(options, held, () => options.showModal());
				return;
			}
			const isStillOpen = () => options.getCurrentThreadId() === threadId && openNumber === openCount;
			options.showLoading();
			options.showModal();
			const saved = await threadData.readSaved(threadId);
			if (!isStillOpen()) {
				return;
			}
			if (saved !== null) {
				options.hideLoading();
				showDownloaded(options, saved, () => {});
				return;
			}
			if (isOffline()) {
				options.hideLoading();
				messengerGetter().error(NOT_SAVED_OFFLINE);
				return;
			}
			const actionMessenger = messengerGetter().info('Downloading thread data for ' + threadId + '...');
			function failDownload(error: unknown): void {
				const message = error instanceof Error ? error.message : String(error);
				console.error('Failed to download thread data', { threadId }, error);
				actionMessenger.update({ type: 'error', message: error instanceof OfflineError ? message : 'Failed to download thread data for ' + threadId + ': ' + message });
			}
			try {
				const threadDataResult = await getThreadData(threadId, actionMessenger);
				if (!threadDataResult.ok) {
					failDownload(threadDataResult.error);
					return;
				}
				if (!isStillOpen()) {
					actionMessenger.update({ type: 'success', message: 'Downloaded thread data for ' + threadId + ' (another thread is now open).' });
					return;
				}
				options.hideLoading();
				options.showThread(shownThreadOf(threadDataResult.value));
				follow(options, threadDataResult.value);
				actionMessenger.update({ type: 'success', message: 'Successfully downloaded thread data for ' + threadId + '.' });
			} catch (error) {
				failDownload(error);
			}
		},

		// Reports progress and the outcome (including the server's error message)
		// in the status strip, so clicking Reply all always gives visible feedback.
		async replyAll(options: ReplyAllOptions): Promise<Result<{ messageId: string }>> {
			if (refuseWhileOffline(REPLY_NOT_SENT_OFFLINE)) {
				return { ok: false, error: new OfflineError(REPLY_NOT_SENT_OFFLINE) };
			}
			if (replyInFlight) {
				console.warn('Ignoring Reply all: a reply is already being sent', { threadId: options.threadId });
				return { ok: false, error: new Error('A reply is already being sent.') };
			}
			replyInFlight = true;
			const handle = messengerGetter().info('Sending reply...');
			try {
				const result = await sendReply(options);
				if (result.ok) {
					handle.update({ type: 'success', message: 'Reply sent.' });
				} else {
					console.error('Failed to send reply', { threadId: options.threadId, inReplyTo: options.inReplyTo }, result.error);
					handle.update({ type: 'error', message: 'Failed to send reply: ' + result.error.message });
				}
				return result;
			} catch (error) {
				console.error('Failed to send reply', { threadId: options.threadId, inReplyTo: options.inReplyTo }, error);
				const failure = error instanceof Error ? error : new Error(String(error));
				handle.update({ type: 'error', message: 'Failed to send reply: ' + failure.message });
				return { ok: false, error: failure };
			} finally {
				replyInFlight = false;
			}
		},

		async downloadAttachment(options: DownloadAttachmentOptions) {
			if (refuseWhileOffline("You're offline, and attachments aren't saved on this device.")) {
				return { ok: false, reason: 'offline' };
			}
			const result = await appApi.getAttachment(options.messageId, options.attachmentId);
			if (!result.ok) {
				showError(result.error);
				return {
					ok: false,
					reason: 'download-failed',
				};
			}
			var resp = result.value;
			options.saveAttachment(
				createBlobFromBase64Data(normalizeBase64AttachmentData(resp.data)),
				options.attachmentName
			);
		},

		deleteCurrentThread: runLeaveInboxAction(
			(threadId, seen) => threadActionController.deleteThread(threadId, seen),
			'delete-failed'
		),

		archiveCurrentThread: runLeaveInboxAction(
			(threadId, seen) => threadActionController.archiveThread(threadId, seen),
			'archive-failed'
		),

		markCurrentThreadAsSpam: runLeaveInboxAction(
			(threadId, seen) => threadActionController.markThreadAsSpam(threadId, seen),
			'mark-spam-failed'
		),

		markCurrentThreadAsNotARealReply: runCurrentThreadAction<SeenThreadWithModal & { replyMessageIds: readonly string[] }>(
			({ threadId, replyMessageIds, seen }) => threadActionController.markNotARealReply(threadId ?? '', replyMessageIds, seen),
			'not-a-real-reply-failed'
		),

		showLabelPicker(options: ShowLabelPickerOptions) {
			return options.openLabelPicker();
		},

		showLaterPicker(options: ShowLaterPickerOptions) {
			if (!options.threadId) {
				messengerGetter().error('Missing thread id.');
				return false;
			}
			options.hideModal();
			return options.openLaterPicker(options.threadId, options.subject || '', options.seen);
		},

		viewOnGmail(options: ViewOnGmailOptions) {
			if (options.threadId) {
				options.openWindow('https://mail.google.com/mail/u/0/#inbox/' + options.threadId, '_blank');
			}
			return false;
		},

		async handleKeydown(options: HandleKeydownOptions) {
			if (options.isReplyFocused()) {
				return;
			}
			if (options.event.key !== 'Delete' || !options.inInbox) {
				return;
			}
			await this.deleteCurrentThread({
				threadId: options.threadId ?? '',
				seen: options.seen,
				hideModal: options.hideModal,
			});
		},
	};
}
