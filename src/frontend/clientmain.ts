import frontendApi from './index.js';
import { showModal, hideModal } from './native_modal.js';
import { createMessenger, silentUnlessFailed, type MsgHandle } from './messenger_shim.js';
import { createAppShellController, isConnected, isServerAccountKnown, type AccountState } from './app_shell_controller.js';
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
import { createActionQueue } from './action_queue.js';
import type { ThreadListView } from '../shared/mailbox.js';
import { createThreadDataStore } from './thread_data_store.js';
import { shownThreadIds } from './thread_data_state.js';
import type { SeenThread } from './seen_thread.js';
import { isUnreachable, type Result, type ThreadDataResponse } from './api.js';
import type { LabelResponse, HideUntilValue } from './api.js';
import { createConnection, createRefuseWhileOffline, whenBackOnline } from './connection.js';
import { createSavedMail, createStoredEraseMarker, type SavedMailbox } from './saved_mail.js';
import { createSavedSettings } from './saved_settings.js';
import { createIndexedDbStorage } from './indexed_db_storage.js';
import { createMailAgeLine } from './mail_age_line.js';
import { createWaitingChanges } from './waiting_changes.js';
import { createCoalescedRefresh, fetchMailboxUnlessStalled } from './mailbox_refresh.js';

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

const ERASE_PENDING_KEY = 'nailbox-erase-saved-mail';
/** Held by the tab that is sending waiting actions. */
const SEND_LOCK = 'nailbox-send-actions';
const QUEUE_CHANNEL = 'nailbox-action-queue';

// String.prototype.hashCode is declared in string_extensions.d.ts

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
	var mailAgeStatus = document.getElementById('mail-age-status')!;
	var waitingChangesButton = document.getElementById('waiting-changes-btn')!;
	var waitingChangesModal = document.getElementById('waiting-changes-modal')!;
	var waitingChangesRoot = document.getElementById('waiting-changes-root');

	var account: AccountState = { kind: 'unknown' };
	var labelsCache: LabelItem[] = [];
	var groupingRulesCache: GroupingRulesConfig = { rules: [] };
	function now(): number {
		return Date.now();
	}
	/** Returns what cancels the timer. */
	function setTimer(callback: () => void, delayMs: number): () => void {
		const timer = setTimeout(callback, delayMs);
		return function() { clearTimeout(timer); };
	}
	// The probe is only run once appApi and appShellController exist.
	const connection = createConnection({ now, probe: function() { return appShellController.checkAccount(); } });
	const appApi = frontendApi.createAppApi(connection);
	const groupingRulesApi = frontendApi.createGroupingRulesApi(connection);
	const savedMail = createSavedMail({
		storage: typeof indexedDB === 'undefined' ? null : createIndexedDbStorage(indexedDB),
		setTimer,
		persist: async function() { return await navigator.storage?.persist?.() ?? false; },
		eraseMarker: createStoredEraseMarker(function() { return localStorage; }, ERASE_PENDING_KEY),
	});
	const mailAgeLine = createMailAgeLine({
		now,
		setTimer,
		show: function({ status, waiting }) {
			// Only on a change, as the line is read out whenever it is set.
			if (mailAgeStatus.textContent !== (status ?? '')) {
				mailAgeStatus.textContent = status;
			}
			if (waitingChangesButton.textContent !== (waiting ?? '')) {
				waitingChangesButton.textContent = waiting;
			}
			waitingChangesButton.hidden = waiting === null;
		},
	});

	const refuseWhileOffline = createRefuseWhileOffline(connection, messengerGetter);
	const savedSettings = createSavedSettings({
		savedMail,
		isOffline: connection.isOffline,
		isAccountConfirmed: function() { return isServerAccountKnown(account); },
	});

	var threadList = createThreadListStore({ now, render: renderThreadList });
	const queueChannel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(QUEUE_CHANNEL);
	const actionQueue = createActionQueue({
		apiFor: function(address) { return frontendApi.createAppApi(connection, address); },
		threadList,
		storage: savedMail.queue,
		account: function() { return appShellController.sender(); },
		isOffline: connection.isOffline,
		now,
		setTimer,
		// Without locks two tabs may send the same action, which the server allows.
		withLock: async function(work) {
			if (navigator.locks === undefined) {
				await work();
			} else {
				await navigator.locks.request(SEND_LOCK, work);
			}
		},
		notifyOtherTabs: function() { queueChannel?.postMessage('changed'); },
	});
	function syncActionQueue(): void {
		actionQueue.sync().catch(function(error: unknown) {
			console.error('Failed to take in the actions of other tabs', error);
			messengerGetter().error("Failed to read the changes waiting to be sent.");
		});
	}
	queueChannel?.addEventListener('message', syncActionQueue);
	savedMail.onMailboxSaved(actionQueue.mailboxSaved);
	connection.subscribe(function(state) {
		// Another account may have been connected from another device meanwhile.
		if (state.kind === 'offline') {
			appShellController.doubtAccount();
		}
		actionQueue.connectionChanged();
	});
	actionQueue.subscribe(function() {
		mailAgeLine.changesChanged({ waiting: actionQueue.waitingCount(), heldUp: actionQueue.heldUpCount() });
	});
	var threadData = createThreadDataStore({
		fetchThreadData: function(threadId, options) { return appApi.getThreadData(threadId, options); },
		mailbox: threadList.mailbox,
		// Not before the server has confirmed whose mail the saved copy is.
		isActive: function() {
			return account.kind === 'confirmed' && !connection.isOffline() && document.visibilityState === 'visible';
		},
		now,
		setTimer,
		saved: savedMail.threads,
		furtherThreadIds: threadList.savedThreadIds,
		isOffline: connection.isOffline,
		onStalled: function() { void connection.probe(); },
	});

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
		threadData.unwatch();
		if (threadViewerIsland) {
			threadViewerIsland.clear();
		}
	}

	function emailAddress(): string | null {
		return isConnected(account) ? account.emailAddress : null;
	}

	function discardShownMail(): void {
		mailboxRefresh.abandon();
		threadList.discard();
		// What still waits to be sent shows again with the next mailbox.
		actionQueue.reapply();
		threadData.discard();
		islands.clearThreadList();
		mailAgeLine.cleared();
		hideModal(threadViewer);
		clearThreadViewerState();
	}

	function renderSetupNeededState(message?: string): void {
		authShellIsland.setSetupNeeded(message);
		discardShownMail();
	}

	function renderDisconnectedState(message?: string): void {
		authShellIsland.setDisconnected(message);
		discardShownMail();
	}

	function renderConnectedState(): void {
		// With saved mail on screen there is nothing to wait for.
		if (threadList.mailbox() === null) {
			authShellIsland.setConnectedLoading({ emailAddress: emailAddress() });
		}
		threadViewerIsland.reloadSettings();
	}

	function applyLabels(labels: LabelItem[]): void {
		labelsCache = labels;
		var labelPickerIslandState = islands.ensureLabelPickerIsland();
		if (labelPickerIslandState) {
			labelPickerIslandState.instance.setLabels(islands.buildLabelPickerLabels());
		}
		var threadListIslandState = islands.ensureThreadListIsland();
		if (threadListIslandState) {
			threadListIslandState.instance.setLabels(labelsCache);
		}
	}

	async function loadLabels(): Promise<Result<void>> {
		const result = await savedSettings.load('labels', appApi.loadLabels);
		if (!result.ok) {
			return result;
		}
		applyLabels(result.value);
		return { ok: true, value: undefined };
	}

	async function showRestoredMail(saved: SavedMailbox): Promise<() => void> {
		// The waiting actions too, so that the list first shows with them.
		const [settings] = await Promise.all([savedSettings.restore(), actionQueue.load()]);
		return function() { showSaved(saved, settings); };
	}

	function showSaved(saved: SavedMailbox, { labels, renderModes, trustedImageSenders }: Awaited<ReturnType<typeof savedSettings.restore>>): void {
		if (labels !== null) {
			applyLabels(labels);
		}
		threadViewerIsland.restoreSettings({ senderRenderModes: renderModes, trustedImageSenders });
		groupingRulesCache = {
			rules: saved.mailbox.groupingRules.rules.map(function(rule) { return { ...rule, conditions: [...rule.conditions] }; }),
		};
		authShellIsland.setConnectedLoading({ emailAddress: saved.emailAddress });
		actionQueue.mailboxSaved(saved.savedAt);
		const view = threadList.snapshotRestored(saved.mailbox, saved.savedAt);
		authShellIsland.setThreadListState(view.groups.length === 0);
		mailAgeLine.restored(saved.savedAt);
	}

	async function loadGroupingRules(): Promise<void> { //TODO: Use Result instead of throwing error.
		var response = await groupingRulesApi.loadRules();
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

	function renderThreadList(view: ThreadListView, pendingStarThreadIds: ReadonlySet<string>, animateRemovals: boolean): void {
		var islandState = islands.ensureThreadListIsland();
		if (islandState) {
			islandState.instance.setView(view, pendingStarThreadIds, animateRemovals);
		}
		authShellIsland.showThreadListState(view.groups.length === 0);
		threadData.listRendered(shownThreadIds(view));
	}

	async function updateUiWithThreadsFromServer(updateMessenger: MsgHandle, signal: AbortSignal = new AbortController().signal): Promise<void> {
		updateMessenger = updateMessenger || messengerGetter().info('Refreshing threads from cache...');
		updateMessenger.update({
			type: 'info',
			message: 'Downloading threads from local cache...'
		});
		const request = threadList.snapshotRequested();
		const askedAs = account;
		const answer = await fetchMailboxUnlessStalled(appApi.loadMailbox, { signal, setTimer });
		if (answer.kind === 'abandoned') {
			updateMessenger.update({ type: 'success', message: 'Stopped waiting for an outdated thread list.' });
			return;
		}
		if (answer.kind === 'stalled') {
			if (threadList.mailbox() === null) {
				authShellIsland.setUnreachable();
			}
			updateMessenger.update({ type: 'info', message: "Gave up waiting, so the thread list wasn't refreshed." });
			void connection.probe();
			return;
		}
		const result = answer.result;
		if (!isConnected(account)) {
			console.info('Not showing a mailbox that arrived after Gmail was disconnected');
			updateMessenger.update({ type: 'success', message: "Gmail isn't connected, so the threads weren't shown." });
			return;
		}
		if (!result.ok) {
			const unreachable = isUnreachable(result.error);
			// With a list already on screen, the message below is enough.
			if (threadList.mailbox() === null) {
				if (unreachable) {
					authShellIsland.setUnreachable();
				} else {
					authShellIsland.setError();
				}
			}
			console.error('Failed to load threads from the server', result.error);
			updateMessenger.update(unreachable
				? { type: 'info', message: "Offline, so the thread list wasn't refreshed." }
				: { type: 'error', message: 'Failed to load threads: ' + (result.error?.message || String(result.error)) });
			return;
		}
		const view = threadList.snapshotReceived(result.value, request);
		actionQueue.mailboxReceived(request.sentAt);
		mailAgeLine.received(request.sentAt);
		// Unconfirmed, the address may be another account's.
		if ((askedAs.kind === 'confirmed' || askedAs.kind === 'expired') && askedAs.emailAddress) {
			savedMail.saveMailbox({ emailAddress: askedAs.emailAddress, savedAt: request.sentAt, mailbox: result.value });
		}
		authShellIsland.setThreadListState(view.groups.length === 0);
		updateMessenger.update({
			type: 'success',
			message: 'GUI updated with cached threads.'
		});
	}

	const mailboxRefresh = createCoalescedRefresh({
		load: updateUiWithThreadsFromServer,
		silentHandle: function() { return silentUnlessFailed(messengerGetter()); },
	});
	const refreshThreadsFromServerCoalesced = mailboxRefresh.refresh;
	connection.subscribe(function(state) {
		if (state.kind === 'offline') {
			mailboxRefresh.outage();
		}
	});

	const TIME_TICK_MS = 60 * 1000;
	const OFFLINE_PROBE_MS = 15 * 1000;
	const THREAD_DATA_MAX_ATTEMPTS = 5;
	const THREAD_DATA_RETRY_BASE_DELAY_MS = 500;

	// Retries only transient failures (network errors, 5xx) while online. The caller reports the final
	// error on the handle, so this only announces the retries.
	function getThreadData(threadId: string, updateMessenger: MsgHandle): Promise<Result<ThreadDataResponse>> {
		return retryWithBackoff(function() { return threadData.load(threadId); }, {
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

	/** seen is what the user saw of the thread where they asked for the picker. */
	function showLaterPicker(threadId: string, subject: string, seen: SeenThread | null): boolean {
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
				await threadActionController.hideThread(selectedThreadId, hideUntil, seen);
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
			seen: threadActionController.seenInBundle(bundleId),
		});
		showModal(labelPicker);
		return false;
	}

	function openSenderRulePicker(senderEmail: string): void {
		if (refuseWhileOffline()) {
			return;
		}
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
		const seen = threadActionController.seenInBundle(bundleId);
		islandState.instance.openForBundle({
			bundleId: bundleId,
			onHideBundle: async function(selectedBundleId: string, hideUntil: HideUntilValue) {
				await threadActionController.hideBundle(selectedBundleId, hideUntil, seen);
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

	var threadUpdatesConnection = createThreadUpdatesSocket({
		onThreadsChanged: function() {
			if (!isConnected(account)) {
				return;
			}
			refreshThreadsFromServerCoalesced(silentUnlessFailed(messengerGetter())).catch(function(error: unknown) {
				console.error('Background thread list refresh (websocket) failed', error);
				messengerGetter().error(error instanceof Error ? error.message : String(error));
			});
		},
		onClose: function() { void connection.probe(); },
		reportError: function(error: unknown) {
			console.error('Thread updates socket failed', error);
			// Only announced if it turns out not to be for being offline.
			void connection.probe().then(function() {
				if (!connection.isOffline()) {
					messengerGetter().error('Live updates from Nailbox failed.');
				}
			});
		},
	});
	var threadActionController = createThreadActionController({
		queue: actionQueue,
		messengerGetter: messengerGetter,
		threadList: threadList,
		refreshThreadList: refreshThreadList,
		forgetThreadData: threadData.forget,
		now,
	});
	var islands = createIslandManager({
		frontendApi: frontendApi,
		groupingRulesApi: groupingRulesApi,
		groupingRulesRoot: groupingRulesRoot,
		groupingRulesDebugRoot: groupingRulesDebugRoot,
		labelPickerRoot: labelPickerRoot,
		laterPickerRoot: laterPickerRoot,
		senderRuleRoot: senderRuleRoot,
		threadListRoot: threadListRoot,
		waitingChangesRoot: waitingChangesRoot,
		onUndoWaitingChange: function(id: string) { waitingChanges.undo(id); },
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
		onSetStarred: threadActionController.setStarred,
		onCreateBundle: threadActionController.createBundle,
		onEditBundle: threadActionController.editBundle,
		onArchiveBundle: function(bundleId: string) { threadListController.archiveBundle(bundleId); },
		onGroupingRulesSaved: loadGroupingRules,
		onOpenLaterPickerForBundle: function(bundleSummary) { showLaterPickerForBundle(bundleSummary.bundleId); },
		onOpenLabelPickerForBundle: function(bundleSummary) { showLabelPickerForBundle(bundleSummary.bundleId); },
		onMoveBundle: async function(bundleId, labelId, seen) {
			await threadActionController.labelBundle(bundleId, labelId, seen);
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
		onUngroup: threadActionController.ungroupBundle,
	});
	const waitingChanges = createWaitingChanges({
		queue: actionQueue,
		undo: threadActionController.undoWaiting,
		now,
		setTimer,
		show: function(rows) { islands.ensureWaitingChangesIsland()?.instance.show(rows); },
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
		threadData: threadData,
		messengerGetter: messengerGetter,
		threadActionController: threadActionController,
		isOffline: connection.isOffline,
		refuseWhileOffline: refuseWhileOffline,
	});
	var appShellController = createAppShellController({
		appApi,
		getAuthStatus: function() {
			return account;
		},
		loadGroupingRules,
		loadLabels,
		messengerGetter,
		renderConnectedState,
		renderDisconnectedState,
		renderSetupNeededState,
		setAuthStatus: function(nextAccount) {
			account = nextAccount;
			authShellIsland.setSignInExpired(account.kind === 'expired');
			actionQueue.accountChanged();
		},
		queue: actionQueue,
		confirm: function(question) { return window.confirm(question); },
		syncThreadsFromGoogle,
		threadUpdatesConnection,
		updateUiWithThreadsFromServer: refreshThreadsFromServerCoalesced,
		renderUnreachableState: function() { authShellIsland.setUnreachable(); },
		savedMail,
		showRestoredMail,
		setTimer,
		hasShownMail: function() { return threadList.mailbox() !== null; },
		discardShownMail,
		isOffline: connection.isOffline,
	});
	actionQueue.onEvent(function(event) {
		if (event.kind === 'account-check-needed') {
			appShellController.doubtAccount();
		}
		if (event.kind === 'sign-in-needed' || event.kind === 'account-check-needed') {
			appShellController.checkAccount().catch(function(error: unknown) {
				console.error('Failed to check the account after a request was refused', { why: event.kind }, error);
				messengerGetter().error('Checking which Gmail account is connected failed.');
			});
		}
	});
	var threadViewerIsland = frontendApi.mountThreadViewerIsland({
		container: threadViewerRoot,
		showModal: function() { showModal(threadViewer); },
		loadSenderRenderModes: function() {
			return savedSettings.forViewer('renderModes', appApi.loadSenderRenderModes, {});
		},
		saveSenderRenderMode: async function(senderEmail, mode) {
			const result = await appApi.saveSenderRenderMode(senderEmail, mode);
			if (!result.ok) {
				throw result.error;
			}
			// So that the saved copy has the change.
			await savedSettings.saveChanged('renderModes', appApi.loadSenderRenderModes);
		},
		loadTrustedImageSenders: function() {
			return savedSettings.forViewer('trustedImageSenders', appApi.loadTrustedImageSenders, []);
		},
		saveTrustedImageSender: async function(senderEmail) {
			const result = await appApi.saveTrustedImageSender(senderEmail);
			if (!result.ok) {
				throw result.error;
			}
			await savedSettings.saveChanged('trustedImageSenders', appApi.loadTrustedImageSenders);
		},
		refuseWhileOffline: refuseWhileOffline,
		isOffline: connection.isOffline,
		summarizeMessage: async function(threadId, messageId) {
			const result = await appApi.summarizeMessage(threadId, messageId);
			if (!result.ok) throw result.error;
			// The held copy lacks the new summary.
			threadData.forget(threadId);
			return result.value;
		},
		hideModal: function() { hideModal(threadViewer); },
		getEmailAddress: emailAddress,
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
				seen: opts.seen,
				hideModal: opts.hideModal,
				openLaterPicker: showLaterPicker,
			});
		},
		onOpenLabelPicker: function({ threadId, subject, seen, hideThreadViewer }) {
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
							seen: seen,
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
			const seen = threadActionController.seenInList(threadSummary.threadId);
			return threadActionController.openLabelPicker({
				threadId: threadSummary.threadId,
				subject: threadSummary.subject,
				setThreadId: function(threadId) {
					var islandState = islands.ensureLabelPickerIsland();
					if (islandState) {
						islandState.instance.open({
							labels: islands.buildLabelPickerLabels(),
							threadId: threadId,
							seen: seen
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
		openLaterPicker: function(threadId, subject) {
			showLaterPicker(threadId, subject, threadActionController.seenInList(threadId));
		},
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
		waitingChangesButton,
		waitingChangesModal,
		waitingChanges,
		threadViewerController,
		islands,
		getThreadViewerThreadId,
		getThreadViewerSeen: function() { return threadViewerIsland ? threadViewerIsland.getSeen() : null; },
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
	// Until that hour's mailbox arrives this retries every minute, e.g. while a
	// phone gets back online, so only the first failure in a row is announced.
	let hourlyRefreshFailed = false;
	const hourlyRefreshHandle: MsgHandle = {
		update: function({ type, message }) {
			if (type === 'error') {
				console.error('Hourly thread list refresh failed', message);
				if (!hourlyRefreshFailed) {
					messengerGetter().error(message);
				}
				hourlyRefreshFailed = true;
			} else if (type === 'success') {
				hourlyRefreshFailed = false;
			}
			return hourlyRefreshHandle;
		},
	};
	function onTimePassed(): void {
		mailAgeLine.refresh();
		if (threadList.tick() && isConnected(account) && !connection.isOffline() && !mailboxRefresh.isRunning()) {
			refreshThreadsFromServerCoalesced(hourlyRefreshHandle).catch(function(error: unknown) {
				console.error('Hourly thread list refresh threw', error);
				messengerGetter().error(error instanceof Error ? error.message : String(error));
			});
		}
	}
	setInterval(onTimePassed, TIME_TICK_MS);
	// Phones freeze timers while the page is in the background.
	function probe(): void {
		void connection.probe();
	}
	document.addEventListener('visibilitychange', function() {
		if (document.visibilityState === 'visible') {
			probe();
			onTimePassed();
			threadData.resume();
			// In case another tab's news didn't arrive while frozen.
			syncActionQueue();
		} else {
			// The page may not get another chance.
			savedMail.flush();
		}
	});
	window.addEventListener('pagehide', function() { savedMail.flush(); });
	// Neither event says whether Nailbox can be reached, so it is asked.
	window.addEventListener('online', probe);
	window.addEventListener('offline', probe);
	setInterval(function() {
		if (connection.isOffline() && document.visibilityState === 'visible') {
			probe();
		}
	}, OFFLINE_PROBE_MS);

	function reportLaunch(launch: Promise<Result<unknown>>): void {
		launch.then(result => {
			if (!result.ok) {
				console.error('Failed to start on the mail', result.error);
				messengerGetter().error(result.error.message);
			}
		}).catch(function(error: unknown) {
			console.error('Failed to start on the mail', error);
			messengerGetter().error(error instanceof Error ? error.message : String(error));
		});
	}
	connection.subscribe(mailAgeLine.connectionChanged);
	whenBackOnline(connection, {
		now,
		setTimer,
		run: function() {
			// Before the mailbox is refetched, so that it may already show them.
			actionQueue.resume();
			reportLaunch(appShellController.reconnected());
			threadData.resume();
		},
	});

	void actionQueue.load();
	reportLaunch(appShellController.initialize());
});
