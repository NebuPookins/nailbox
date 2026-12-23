import frontendApi from './index.js';
import { showModal, hideModal } from './native_modal.js';
import { createMessenger, silentUnlessFailed, type MsgHandle } from './messenger_shim.js';
import { createAppShellController } from './app_shell_controller.js';
import { createThreadListController } from './thread_list_controller.js';
import {
	createThreadActionController,
} from './thread_action_controller.js';
import { createThreadViewerController } from './thread_viewer_controller.js';
import { retryWithBackoff } from './retry.js';
import { createIslandManager } from './island_manager.js';
import { wireModals } from './modal_wiring.js';
import { createThreadUpdatesSocket } from './thread_updates_socket.js';
import { type ThreadOpenPayload } from './thread_grouping.js';
import type { GroupingRulesConfig } from '../shared/types/grouping_rules.js';
import { createThreadListStore } from './thread_list_store.js';
import { bundleThreadIds, inboxBundleThreadIds, type MailboxAction } from '../shared/mailbox_actions.js';
import type { SetHideUntil, ThreadListView } from '../shared/mailbox.js';
import { newBundleId } from '../shared/bundle_id.js';
import type { Result, ThreadDataResponse } from './api.js';
import type { LabelResponse, HideUntilValue, AppApi } from './api.js';

// Saves a blob through the browser's download prompt.
function saveAs(blob: Blob, fileName: string): void {
	const url = URL.createObjectURL(blob);
	const link = document.createElement('a');
	link.href = url;
	link.download = fileName;
	link.click();
	// Revoking right away can cancel the download in some browsers.
	setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// String.prototype.hashCode is declared in string_extensions.d.ts

interface AuthStatus {
	configured: boolean;
	connected: boolean;
	emailAddress: string | null;
	scopes: string[];
}

type LabelItem = LabelResponse & { hue?: number };

document.addEventListener('DOMContentLoaded', function() {
	var messengerGetter = (function() {
		var messenger = createMessenger();
		return function() { return messenger; };
	})();

	var threadListRoot = document.getElementById('thread-list-root');
	var authShellStatusRoot = document.getElementById('auth-shell-status-root')!;
	var authShellControlsRoot = document.getElementById('auth-shell-controls-root')!;
	var threadViewer = document.getElementById('thread-viewer')!;
	var threadViewerRoot = document.getElementById('thread-viewer-root')!;
	var labelPicker = document.getElementById('label-picker')!;
	var labelPickerRoot = document.getElementById('label-picker-root');
	var laterPicker = document.getElementById('later-picker')!;
	var laterPickerRoot = document.getElementById('later-picker-root');
	var settingsBtn = document.getElementById('settings-btn')!;
	var settingsModal = document.getElementById('settings-modal')!;
	var groupingRulesRoot = document.getElementById('grouping-rules-root');
	var groupingRulesDebugModal = document.getElementById('grouping-rules-debug-modal')!;
	var groupingRulesDebugRoot = document.getElementById('grouping-rules-debug-root');
	var senderRuleModal = document.getElementById('sender-rule-modal')!;
	var senderRuleRoot = document.getElementById('sender-rule-root');

	var authStatus: AuthStatus = {
		configured: false,
		connected: false,
		emailAddress: null,
		scopes: []
	};
	var labelsCache: LabelItem[] = [];
	var groupingRulesCache: GroupingRulesConfig = { rules: [] };
	var threadRefreshInFlight = false;
	var pendingThreadRefresh = false;
	var threadList = createThreadListStore({ now: function() { return Date.now(); }, render: renderThreadList });

	String.prototype.hashCode = function(this: string): number {
		var hash = 0;
		var i;
		var chr;
		if (this.length === 0) {
			return hash;
		}
		for (i = 0; i < this.length; i++) {
			chr = this.charCodeAt(i);
			hash = ((hash << 5) - hash) + chr;
			hash |= 0;
		}
		return hash;
	};

	function getThreadViewerThreadId(): string | null {
		return threadViewerIsland ? threadViewerIsland.getThreadId() : null;
	}

	function isThreadViewerThreadInInbox(): boolean {
		return threadViewerIsland ? threadViewerIsland.isInInbox() : true;
	}

	function clearThreadViewerState(): void {
		if (threadViewerIsland) {
			threadViewerIsland.clear();
		}
	}

function renderSetupNeededState(message?: string): void {
		authShellIsland.setSetupNeeded(message);
		threadList.discard();
		islands.clearThreadList();
	}

	function renderDisconnectedState(message?: string): void {
		authShellIsland.setDisconnected(message);
		threadList.discard();
		islands.clearThreadList();
	}

	function renderConnectedState(): void {
		authShellIsland.setConnectedLoading({ emailAddress: authStatus.emailAddress });
	}

	async function loadLabels(): Promise<Result<void>> {
		const result = await appApi.loadLabels();
		if (!result.ok) {
			return result;
		}
		labelsCache = result.value;
		var labelPickerIslandState = islands.ensureLabelPickerIsland();
		if (labelPickerIslandState) {
			labelPickerIslandState.instance.setLabels(islands.buildLabelPickerLabels());
		}
		var threadListIslandState = islands.ensureThreadListIsland();
		if (threadListIslandState) {
			threadListIslandState.instance.setLabels(labelsCache);
		}
		return { ok: true, value: undefined };
	}

	async function loadGroupingRules(): Promise<void> { //TODO: Use Result instead of throwing error.
		var rulesApi = frontendApi.createGroupingRulesApi();
		var response = await rulesApi.loadRules();
		if (!response.ok) {
			throw response.error instanceof Error ? response.error : new Error('Failed to load grouping rules.');
		}
		groupingRulesCache = response.value;
	}

	async function syncThreadsFromGoogle(updateMessenger: MsgHandle): Promise<void> {
		updateMessenger = updateMessenger || messengerGetter().info('Syncing Gmail...');
		updateMessenger.update({
			type: 'info',
			message: 'Syncing Gmail to local cache...'
		});
		const result = await appApi.syncThreadsFromGoogle();
		if (!result.ok) {
			updateMessenger.update({
				type: 'error',
				message: 'Failed to sync Gmail: ' + (result.error?.message || String(result.error))
			});
			return;
		}
		var resp = result.value;
		var failedResults = Array.isArray(resp.results) ? resp.results.filter(function(result) {
			return result.status >= 400;
		}) : [];
		if (failedResults.length > 0) {
			var displayedThreadIds = failedResults.slice(0, 5).map(function(result) {
				return result.threadId;
			});
			var moreCount = failedResults.length - displayedThreadIds.length;
			var details = displayedThreadIds.join(', ');
			if (moreCount > 0) {
				details += ' +' + moreCount + ' more';
			}
			updateMessenger.update({
				type: 'error',
				message: 'Synced ' + resp.syncedThreadCount + ' Gmail threads, but ' +
					failedResults.length + ' failed: ' + details + '.'
			});
			return;
		}
		updateMessenger.update({
			type: 'success',
			message: 'Synced ' + resp.syncedThreadCount + ' Gmail threads.'
		});
	}

	function renderThreadList(view: ThreadListView, pendingStarThreadIds: ReadonlySet<string>): void {
		var islandState = islands.ensureThreadListIsland();
		if (islandState) {
			islandState.instance.setView(view, pendingStarThreadIds);
		}
		authShellIsland.showThreadListState(view.groups.length === 0);
	}

	async function updateUiWithThreadsFromServer(updateMessenger: MsgHandle): Promise<void> {
		updateMessenger = updateMessenger || messengerGetter().info('Refreshing threads from cache...');
		updateMessenger.update({
			type: 'info',
			message: 'Downloading threads from local cache...'
		});
		const requestedAt = threadList.snapshotRequested();
		const result = await appApi.loadMailbox();
		if (!result.ok) {
			authShellIsland.setError();
			console.error('Failed to load threads from the server', result.error);
			updateMessenger.update({
				type: 'error',
				message: 'Failed to load threads: ' + (result.error?.message || String(result.error))
			});
			return;
		}
		const view = threadList.snapshotReceived(result.value, requestedAt);
		if (view.groups.length === 0) {
			authShellIsland.setEmpty();
		} else {
			authShellIsland.setIdle();
		}
		updateMessenger.update({
			type: 'success',
			message: 'GUI updated with cached threads.'
		});
	}

	async function refreshThreadsFromServerCoalesced(updateMessenger: MsgHandle): Promise<void> {
		if (threadRefreshInFlight) {
			pendingThreadRefresh = true;
			updateMessenger.update({ type: 'success', message: 'A refresh is already running; the thread list will update again when it finishes.' });
			return;
		}
		threadRefreshInFlight = true;
		try {
			await updateUiWithThreadsFromServer(updateMessenger);
		} finally {
			threadRefreshInFlight = false;
			if (pendingThreadRefresh) {
				pendingThreadRefresh = false;
				await refreshThreadsFromServerCoalesced(silentUnlessFailed(messengerGetter()));
			}
		}
	}

	const TIME_TICK_MS = 60 * 1000;
	const THREAD_DATA_MAX_ATTEMPTS = 5;
	const THREAD_DATA_RETRY_BASE_DELAY_MS = 500;

	// Retries only transient failures (network errors, 5xx). The caller reports the final
	// error on the handle, so this only announces the retries.
	function getThreadData(threadId: string, updateMessenger: MsgHandle): Promise<Result<ThreadDataResponse>> {
		return retryWithBackoff(function() { return appApi.getThreadData(threadId); }, {
			maxAttempts: THREAD_DATA_MAX_ATTEMPTS,
			baseDelayMs: THREAD_DATA_RETRY_BASE_DELAY_MS,
			sleep: function(ms) { return new Promise<void>(function(resolve) { setTimeout(resolve, ms); }); },
			onRetry: function({ failedAttempt, maxAttempts }) {
				updateMessenger.update({
					type: 'info',
					message: 'Failed to get thread data, retrying (attempt ' + (failedAttempt + 1) + ' of ' + maxAttempts + ')...'
				});
			},
		});
	}

	/** The hide-until as of now, the moment the user chose it. */
	function hideUntilFromNow(value: HideUntilValue): SetHideUntil {
		return { ...value, hiddenOn: Date.now() };
	}

	function showLaterPicker(threadId: string, subject: string): boolean {
		var islandState = islands.ensureLaterPickerIsland();
		if (!threadId) {
			messengerGetter().error('Missing thread id.');
			return false;
		}
		if (!islandState) {
			messengerGetter().error('Failed to load later picker');
			return false;
		}
		laterPicker.querySelector('.modal-title')!.textContent = subject || '';
		islandState.instance.open({
			onHideThread: async function(selectedThreadId: string, hideUntil: HideUntilValue) {
				var updateMsg = messengerGetter().info('Hiding thread ' + selectedThreadId + '.');
				const result = await threadList.run(
					[{ type: 'hide', threadIds: [selectedThreadId], hideUntil: hideUntilFromNow(hideUntil) }],
					function() { return appApi.hideThread(selectedThreadId, hideUntil); },
				);
				if (!result.ok) {
					updateMsg.update({ type: 'error', message: result.error.message || 'Failed to hide thread.' });
					return;
				}
				updateMsg.update({
					type: 'success',
					message: 'Successfully hid thread ' + selectedThreadId + '.'
				});
			},
			threadId: threadId
		});
		showModal(laterPicker);
		return false;
	}

	function showLabelPickerForBundle(bundleId: string): boolean {
		var islandState = islands.ensureLabelPickerIsland();
		if (!bundleId) {
			messengerGetter().error('Missing bundle id.');
			return false;
		}
		if (!islandState) {
			messengerGetter().error('Failed to load label picker');
			return false;
		}
		labelPicker.querySelector('.modal-title')!.textContent = 'Label Bundle';
		islandState.instance.openForBundle({
			labels: islands.buildLabelPickerLabels(),
			bundleId: bundleId,
		});
		showModal(labelPicker);
		return false;
	}

	function openSenderRulePicker(senderEmail: string): void {
		var islandState = islands.ensureSenderRuleIsland();
		if (!islandState) {
			messengerGetter().error('Failed to load sender rule picker.');
			return;
		}
		islandState.instance.open(senderEmail);
	}

	function showLaterPickerForBundle(bundleId: string): boolean {
		var islandState = islands.ensureLaterPickerIsland();
		if (!bundleId) {
			messengerGetter().error('Missing bundle id.');
			return false;
		}
		if (!islandState) {
			messengerGetter().error('Failed to load later picker');
			return false;
		}
		laterPicker.querySelector('.modal-title')!.textContent = 'Bundle';
		islandState.instance.openForBundle({
			bundleId: bundleId,
			onHideBundle: async function(selectedBundleId: string, hideUntil: HideUntilValue) {
				var updateMsg = messengerGetter().info('Hiding bundle ' + selectedBundleId + '.');
				const mailbox = threadList.mailbox();
				const result = await threadList.run(
					mailbox === null ? [] : [{ type: 'hide', threadIds: bundleThreadIds(mailbox, selectedBundleId), hideUntil: hideUntilFromNow(hideUntil) }],
					function() { return appApi.hideBundle(selectedBundleId, hideUntil); },
				);
				if (!result.ok) {
					updateMsg.update({ type: 'error', message: result.error.message || 'Failed to hide bundle.' });
					return;
				}
				updateMsg.update({
					type: 'success',
					message: 'Bundle hidden.'
				});
			},
		});
		showModal(laterPicker);
		return false;
	}

	function refreshThreadList(): void {
		refreshThreadsFromServerCoalesced(silentUnlessFailed(messengerGetter())).catch(function(error: unknown) {
			console.error('Background thread list refresh failed', error);
			messengerGetter().error(error instanceof Error ? error.message : String(error));
		});
	}

	var appApi: AppApi = frontendApi.createAppApi();
	var threadUpdatesConnection = createThreadUpdatesSocket({
		onThreadsChanged: function() {
			if (!authStatus.connected) {
				return;
			}
			refreshThreadsFromServerCoalesced(silentUnlessFailed(messengerGetter())).catch(function(error: unknown) {
				console.error('Background thread list refresh (websocket) failed', error);
				messengerGetter().error(error instanceof Error ? error.message : String(error));
			});
		},
		reportError: function(error: unknown) {
			messengerGetter().error(error instanceof Error ? error.message : String(error));
		},
	});
	var threadActionController = createThreadActionController({
		appApi: appApi,
		messengerGetter: messengerGetter,
		threadList: threadList,
	});
	var islands = createIslandManager({
		frontendApi: frontendApi,
		groupingRulesRoot: groupingRulesRoot,
		groupingRulesDebugRoot: groupingRulesDebugRoot,
		labelPickerRoot: labelPickerRoot,
		laterPickerRoot: laterPickerRoot,
		senderRuleRoot: senderRuleRoot,
		threadListRoot: threadListRoot,
		hideSettingsModal: function() { hideModal(settingsModal); },
		hideLabelPicker: function() { hideModal(labelPicker); },
		hideLaterPicker: function() { hideModal(laterPicker); },
		showGroupingRulesDebugModal: function() { showModal(groupingRulesDebugModal); },
		hideGroupingRulesDebugModal: function() { hideModal(groupingRulesDebugModal); },
		showSenderRuleModal: function() { showModal(senderRuleModal); },
		hideSenderRuleModal: function() { hideModal(senderRuleModal); },
		threadActionController: threadActionController,
		getLabels: function() { return labelsCache; },
		updateUiWithThreadsFromServer: updateUiWithThreadsFromServer,
		messengerGetter: messengerGetter,
		reportAsyncError: function(error: unknown) {
			messengerGetter().error(error instanceof Error ? error.message : String(error));
		},
		onArchiveThread: function(threadId) { threadListController.archiveThread(threadId); },
		onDeleteThread: function(threadId) { threadListController.deleteThread(threadId); },
		onMarkThreadAsSpam: function(threadId) { threadListController.markThreadAsSpam(threadId); },
		onNoReplyNeeded: function(payload) { threadListController.markNoReplyNeeded(payload); },
		onOpenLaterPickerForThread: function(threadSummary) { threadListController.openLaterPicker(threadSummary); },
		onOpenLabelPickerForThread: function(threadSummary) { threadListController.openLabelPicker(threadSummary); },
		onOpenThread: function(threadSummary) { threadListController.openThread(threadSummary); },
		onSetStarred: async function({ threadId, starred }) {
			var updateMsg = messengerGetter().info((starred ? 'Starring' : 'Unstarring') + ' thread ' + threadId + '...');
			const result = await threadList.run([{ type: 'set-starred', threadId, starred }], function() { return starred ? appApi.starThread(threadId) : appApi.unstarThread(threadId); });
			if (!result.ok) {
				updateMsg.update({ type: 'error', message: result.error.message || ('Failed to ' + (starred ? 'star' : 'unstar') + ' thread.') });
				return;
			}
			// The server only broadcasts when the cached copy changed, so refresh regardless.
			refreshThreadList();
			updateMsg.update({ type: 'success', message: starred ? 'Thread starred.' : 'Thread unstarred.' });
		},
		onCreateBundle: async function(threadIds: string[]) {
			const bundleId = newBundleId(function(bytes) { return crypto.getRandomValues(bytes); });
			const result = await threadList.run(
				[{ type: 'create-bundle', bundle: { bundleId, threadIds, createdAt: Date.now() } }],
				function() { return appApi.createBundle(bundleId, threadIds); },
			);
			if (!result.ok) {
				messengerGetter().error(result.error.message);
				return;
			}
			refreshThreadList();
		},
		onEditBundle: async function(bundleId: string, threadIds: string[], mergeBundleIds: string[]) {
			const result = await threadList.run(
				[{ type: 'update-bundle', bundleId, threadIds, mergeBundleIds }],
				function() { return appApi.updateBundle(bundleId, threadIds, mergeBundleIds); },
			);
			if (!result.ok) {
				messengerGetter().error(result.error.message);
				return;
			}
			refreshThreadList();
		},
		onArchiveBundle: function(bundleId: string) { threadListController.archiveBundle(bundleId); },
		onGroupingRulesSaved: loadGroupingRules,
		onOpenLaterPickerForBundle: function(bundleSummary) { showLaterPickerForBundle(bundleSummary.bundleId); },
		onOpenLabelPickerForBundle: function(bundleSummary) { showLabelPickerForBundle(bundleSummary.bundleId); },
		onMoveBundle: async function(bundleId: string, labelId: string) {
			var updateMsg = messengerGetter().info('Labeling bundle ' + bundleId + '...');
			const mailbox = threadList.mailbox();
			const actions: MailboxAction[] = mailbox === null
				? []
				: [{ type: 'leave-inbox', threadIds: inboxBundleThreadIds(mailbox, bundleId), to: { kind: 'label', labelId } }];
			const result = await threadList.run(actions, function() { return appApi.addLabelToBundle(bundleId, labelId); });
			if (!result.ok) {
				updateMsg.update({ type: 'error', message: result.error.message || 'Failed to label bundle.' });
				return;
			}
			updateMsg.update({
				type: 'success',
				message: 'Bundle labeled and removed from inbox.'
			});
		},
		onDebugGrouping: function(item) {
			var debugIslandState = islands.ensureGroupingRulesDebugIsland();
			if (!debugIslandState) {
				messengerGetter().error('Failed to load grouping rules debug viewer.');
				return;
			}
			debugIslandState.instance.open(item, groupingRulesCache);
		},
		onAddSenderRule: openSenderRulePicker,
		onUngroup: async function(bundleId: string) {
			var updateMsg = messengerGetter().info('Ungrouping bundle ' + bundleId + '...');
			const result = await threadList.run([{ type: 'delete-bundle', bundleId }], function() { return appApi.deleteBundle(bundleId); });
			if (!result.ok) {
				updateMsg.update({ type: 'error', message: result.error.message || 'Failed to ungroup bundle.' });
				return;
			}
			refreshThreadList();
			updateMsg.update({
				type: 'success',
				message: 'Bundle ungrouped.'
			});
		},
	});
	var authShellIsland = frontendApi.mountAuthShellIsland({
		statusContainer: authShellStatusRoot,
		authControlsContainer: authShellControlsRoot,
		onDisconnect: async function() {
			try {
				await appShellController.disconnectGmail();
			} catch (error) {
				messengerGetter().error(error instanceof Error ? error.message : String(error));
			}
		},
		onRefreshNow: async function() {
			try {
				await appShellController.refreshNow();
			} catch (error) {
				messengerGetter().error(error instanceof Error ? error.message : String(error));
			}
		},
	});
	var threadViewerController = createThreadViewerController({
		appApi: appApi,
		getThreadData: getThreadData,
		messengerGetter: messengerGetter,
		threadActionController: threadActionController
	});
	var appShellController = createAppShellController({
		appApi,
		getAuthStatus: function() {
			return authStatus;
		},
		loadGroupingRules,
		loadLabels,
		messengerGetter,
		renderConnectedState,
		renderDisconnectedState,
		renderSetupNeededState,
		setAuthStatus: function(nextAuthStatus) {
			authStatus = nextAuthStatus as AuthStatus;
		},
		syncThreadsFromGoogle,
		threadUpdatesConnection,
		updateUiWithThreadsFromServer,
	});
	var threadViewerIsland = frontendApi.mountThreadViewerIsland({
		container: threadViewerRoot,
		showModal: function() { showModal(threadViewer); },
		loadSenderRenderModes: async function() {
			const result = await appApi.loadSenderRenderModes();
			if (!result.ok) {
				throw result.error;
			}
			return result.value;
		},
		saveSenderRenderMode: async function(senderEmail, mode) {
			const result = await appApi.saveSenderRenderMode(senderEmail, mode);
			if (!result.ok) {
				throw result.error;
			}
		},
		loadTrustedImageSenders: async function() {
			const result = await appApi.loadTrustedImageSenders();
			if (!result.ok) {
				throw result.error;
			}
			return result.value;
		},
		saveTrustedImageSender: async function(senderEmail) {
			const result = await appApi.saveTrustedImageSender(senderEmail);
			if (!result.ok) {
				throw result.error;
			}
		},
		summarizeMessage: async function(threadId, messageId) {
			const result = await appApi.summarizeMessage(threadId, messageId);
			if (!result.ok) throw result.error;
			return result.value;
		},
		hideModal: function() { hideModal(threadViewer); },
		getEmailAddress: function() { return authStatus.emailAddress; },
		reportError: function(error: unknown) {
			messengerGetter().error(error instanceof Error ? error.message : String(error));
		},
		onAddSenderRule: openSenderRulePicker,
		onReplyAll: async function(opts) {
			await threadViewerController.replyAll(opts);
		},
		onDownloadAttachment: async function(opts) {
			await threadViewerController.downloadAttachment({
				attachmentId: opts.attachmentId,
				attachmentName: opts.attachmentName,
				messageId: opts.messageId,
				saveAttachment: function(blob, attachmentName) {
					saveAs(blob, attachmentName);
				},
			});
		},
		onDeleteThread: async function(opts) {
			await threadViewerController.deleteCurrentThread(opts);
		},
		onArchiveThread: async function(opts) {
			await threadViewerController.archiveCurrentThread(opts);
		},
		onMarkThreadAsSpam: async function(opts) {
			await threadViewerController.markCurrentThreadAsSpam(opts);
		},
		onNotARealReply: async function(opts) {
			await threadViewerController.markCurrentThreadAsNotARealReply(opts);
		},
		onOpenLaterPicker: function(opts) {
			return threadViewerController.showLaterPicker({
				threadId: opts.threadId,
				subject: opts.subject,
				hideModal: opts.hideModal,
				openLaterPicker: showLaterPicker,
			});
		},
		onOpenLabelPicker: function({ threadId, subject, hideThreadViewer }) {
			return threadActionController.switchFromThreadViewerToLabelPicker({
				threadId: threadId,
				subject: subject,
				hideThreadViewer: hideThreadViewer,
				setThreadId: function(tid) {
					var islandState = islands.ensureLabelPickerIsland();
					if (islandState) {
						islandState.instance.open({
							labels: islands.buildLabelPickerLabels(),
							threadId: tid,
						});
					}
				},
				setTitle: function(s) {
					labelPicker.querySelector('.modal-title')!.textContent = s;
				},
				show: function() {
					showModal(labelPicker);
				},
			});
		},
		onViewOnGmail: function({ threadId }) {
			return threadViewerController.viewOnGmail({
				threadId: threadId,
				openWindow: function(url, target) { window.open(url, target); },
			});
		},
	});
	function openThreadViewer(threadSummary: Partial<ThreadOpenPayload>) {
		return threadViewerIsland.open(threadSummary);
	}
	var threadListController = createThreadListController({
		openLabelPicker: function(threadSummary) {
			return threadActionController.openLabelPicker({
				threadId: threadSummary.threadId,
				subject: threadSummary.subject,
				setThreadId: function(threadId) {
					var islandState = islands.ensureLabelPickerIsland();
					if (islandState) {
						islandState.instance.open({
							labels: islands.buildLabelPickerLabels(),
							threadId: threadId
						});
					}
				},
				setTitle: function(subject) {
					labelPicker.querySelector('.modal-title')!.textContent = subject;
				},
				show: function() {
					showModal(labelPicker);
				}
			});
		},
		openLaterPicker: showLaterPicker,
		openLaterPickerForBundle: function(bundleSummary) { showLaterPickerForBundle(bundleSummary.bundleId); },
		openThreadViewer,
		reportError: function(error: unknown) {
			messengerGetter().error(error instanceof Error ? error.message : String(error));
		},
		threadActionController: threadActionController,
		threadViewerController: threadViewerController
	});

	wireModals({
		threadViewer,
		labelPicker,
		laterPicker,
		settingsBtn,
		settingsModal,
		groupingRulesDebugModal,
		senderRuleModal,
		threadViewerController,
		islands,
		getThreadViewerThreadId,
		isThreadViewerThreadInInbox,
		clearThreadViewerState,
		messengerGetter,
		reportAsyncError: function(error: unknown) {
			messengerGetter().error(error instanceof Error ? error.message : String(error));
		},
	});

	// Snoozed threads reappear and reminders are raised as time passes. A new
	// hour also reshuffles all the "when I have time" threads, of which the
	// mailbox holds only this hour's top ones.
	function onTimePassed(): void {
		if (threadList.tick() && authStatus.connected) {
			refreshThreadList();
		}
	}
	setInterval(onTimePassed, TIME_TICK_MS);
	// Phones freeze timers while the page is in the background.
	document.addEventListener('visibilitychange', function() {
		if (document.visibilityState === 'visible') {
			onTimePassed();
		}
	});

	appShellController.initialize().then(result => {
		if (!result.ok) {
			messengerGetter().error(result.error.message);
		}
	}).catch(function(error: unknown) {
		messengerGetter().error(error instanceof Error ? error.message : String(error));
	});
});
