import { showModal, hideModal } from './native_modal.js';
import type { Messenger, MsgHandle } from './messenger_shim.js';
import type { SeenThread } from './seen_thread.js';

interface ThreadViewerController {
	handleKeydown(opts: {
		event: KeyboardEvent;
		hideModal(): void;
		isReplyFocused(): boolean;
		threadId: string | null;
		seen: SeenThread | null;
		inInbox: boolean;
	}): Promise<void>;
}

interface Islands {
	ensureLabelPickerIsland(): { instance: { clear(): void } } | null;
	ensureLaterPickerIsland(): { instance: { clear(): void } } | null;
	ensureGroupingRulesIsland(): { instance: { refresh(): void }; wasCreated: boolean } | null;
	ensureGroupingRulesDebugIsland(): { instance: { clear(): void } } | null;
	ensureSenderRuleIsland(): { instance: { clear(): void } } | null;
	ensureWaitingChangesIsland(): { instance: { clear(): void } } | null;
}

export function wireModals({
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
	getThreadViewerSeen,
	isThreadViewerThreadInInbox,
	clearThreadViewerState,
	messengerGetter,
	reportAsyncError,
}: {
	threadViewer: HTMLElement;
	labelPicker: HTMLElement;
	laterPicker: HTMLElement;
	settingsBtn: HTMLElement;
	settingsModal: HTMLElement;
	groupingRulesDebugModal: HTMLElement;
	senderRuleModal: HTMLElement;
	waitingChangesButton: HTMLElement;
	waitingChangesModal: HTMLElement;
	waitingChanges: { open(): void; close(): void };
	threadViewerController: ThreadViewerController;
	islands: Islands;
	getThreadViewerThreadId(): string | null;
	getThreadViewerSeen(): SeenThread | null;
	isThreadViewerThreadInInbox(): boolean;
	clearThreadViewerState(): void;
	messengerGetter(): Messenger;
	reportAsyncError(error: unknown): void;
}): void {
	threadViewer.addEventListener('keydown', async function(event) {
		try {
			await threadViewerController.handleKeydown({
				event: event,
				hideModal: function() {
					hideModal(threadViewer);
				},
				isReplyFocused: function() {
					return threadViewer.querySelector('textarea') === document.activeElement;
				},
				threadId: getThreadViewerThreadId(),
				seen: getThreadViewerSeen(),
				inInbox: isThreadViewerThreadInInbox(),
			});
		} catch (error) {
			reportAsyncError(error);
		}
	});

	threadViewer.addEventListener('hidden.bs.modal', function() {
		clearThreadViewerState();
	});

	labelPicker.addEventListener('hidden.bs.modal', function() {
		var islandState = islands.ensureLabelPickerIsland();
		if (islandState && typeof islandState.instance.clear === 'function') {
			islandState.instance.clear();
		}
	});

	laterPicker.addEventListener('hidden.bs.modal', function() {
		var islandState = islands.ensureLaterPickerIsland();
		if (islandState && typeof islandState.instance.clear === 'function') {
			islandState.instance.clear();
		}
	});

	settingsBtn.addEventListener('click', function() {
		var islandState = islands.ensureGroupingRulesIsland();
		if (!islandState) {
			messengerGetter().error('Failed to load grouping rules editor');
			return;
		}
		if (!islandState.wasCreated) {
			islandState.instance.refresh();
		}
		showModal(settingsModal);
	});

	settingsModal.querySelectorAll('[data-dismiss="modal"]').forEach(function(btn) {
		btn.addEventListener('click', function() {
			hideModal(settingsModal);
		});
	});

	groupingRulesDebugModal.addEventListener('hidden.bs.modal', function() {
		var islandState = islands.ensureGroupingRulesDebugIsland();
		if (islandState && typeof islandState.instance.clear === 'function') {
			islandState.instance.clear();
		}
	});

	senderRuleModal.addEventListener('hidden.bs.modal', function() {
		var islandState = islands.ensureSenderRuleIsland();
		if (islandState && typeof islandState.instance.clear === 'function') {
			islandState.instance.clear();
		}
	});

	waitingChangesButton.addEventListener('click', function() {
		if (!islands.ensureWaitingChangesIsland()) {
			messengerGetter().error('Failed to load the list of waiting changes');
			return;
		}
		waitingChanges.open();
		showModal(waitingChangesModal);
	});

	waitingChangesModal.querySelectorAll('[data-dismiss="modal"]').forEach(function(btn) {
		btn.addEventListener('click', function() {
			hideModal(waitingChangesModal);
		});
	});

	waitingChangesModal.addEventListener('hidden.bs.modal', function() {
		waitingChanges.close();
		islands.ensureWaitingChangesIsland()?.instance.clear();
		// Does nothing if the button is hidden, as nothing waits.
		waitingChangesButton.focus();
	});
}
