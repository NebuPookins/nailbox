import type { Messenger, MsgHandle } from './messenger_shim.js';
import { filterSelectableLabels } from './thread_action_controller.js';
import type { NoReplyNeededPayload, SetStarredPayload, ThreadOpenPayload } from './thread_grouping.js';
import type { ThreadRowItem } from '../shared/types/thread.js';
import type { ThreadListView } from '../shared/mailbox.js';
import type { GroupingRulesConfig } from '../shared/types/grouping_rules.js';
import type { GroupingRulesApi, HideUntilValue } from './api.js';
import type { SeenBundle, SeenThread } from './seen_thread.js';
import type { GroupingRulesDebugIsland } from './grouping_rules_debug_island.js';
import type { SenderRuleIsland } from './sender_rule_island.js';
import type { WaitingChangesIsland } from './waiting_changes_island.js';

interface LabelData {
	id: string;
	name?: string;
	type?: string;
	labelListVisibility?: string;
	hue?: number;
}

interface ThreadActionController {
	moveThreadToLabel(threadId: string, labelId: string, seen: SeenThread | null): Promise<{ ok: boolean } | undefined>;
}

interface GroupingRulesIsland {
	refresh(): void;
}

export interface Notify {
	error?: (msg: string) => void;
	success?: (msg: string) => void;
}

interface LaterPickerPayload {
	threadId: string;
	subject: string;
}

interface BundleLaterPickerPayload {
	bundleId: string;
}

interface LaterPickerIsland {
	open(opts: { onHideThread: (threadId: string, hideUntil: HideUntilValue) => Promise<void>; threadId: string }): void;
	openForBundle(opts: { bundleId: string; onHideBundle: (bundleId: string, hideUntil: HideUntilValue) => Promise<void> }): void;
	clear(): void;
}

interface LabelPickerIsland {
	open(opts: { labels?: LabelData[]; threadId?: string | null; seen: SeenThread | null }): void;
	openForBundle(opts: { labels?: LabelData[]; bundleId: string; seen: SeenBundle }): void;
	setLabels(labels: LabelData[]): void;
	clear(): void;
}

interface ThreadListIsland {
	setView(view: ThreadListView, pendingStarThreadIds: ReadonlySet<string>, animateRemovals: boolean): void;
	setLabels(labels: LabelData[]): void;
}

interface IslandState<T> {
	instance: T;
	wasCreated: boolean;
}

interface FrontendApi {
	mountGroupingRulesSettings?(opts: { container: Element; api: GroupingRulesApi; onSaved?: () => void }): GroupingRulesIsland;
	mountGroupingRulesDebugIsland?(opts: { container: Element; showModal: () => void; hideModal: () => void }): GroupingRulesDebugIsland;
	mountSenderRulePicker?(opts: { container: Element; api: GroupingRulesApi; showModal: () => void; hideModal: () => void; onSaved: () => void }): SenderRuleIsland;
	mountLaterPickerIsland?(opts: { container: Element; notify: Notify; onDismiss?: () => void }): LaterPickerIsland;
	mountLabelPickerIsland?(opts: { container: Element; notify: Notify; onDismiss?: () => void; onMoveThread?: (threadId: string, labelId: string, seen: SeenThread | null) => Promise<{ ok: boolean } | undefined>; onMoveBundle?: (bundleId: string, labelId: string, seen: SeenBundle) => Promise<void> }): LabelPickerIsland;
	mountWaitingChangesIsland?(opts: { container: Element; onUndo: (id: string) => void }): WaitingChangesIsland;
	mountThreadListIsland?(opts: {
		container: Element;
		onAddSenderRule: (senderEmail: string) => void;
		onArchive: (id: string) => void;
		onDelete: (id: string) => void;
		onMarkSpam: (id: string) => void;
		onNoReplyNeeded: (payload: NoReplyNeededPayload) => void;
		onOpenLaterPicker: (payload: LaterPickerPayload) => void;
		onOpenLabelPicker: (payload: LaterPickerPayload) => void;
		onOpenThread: (payload: ThreadOpenPayload) => void;
		onSetStarred: (payload: SetStarredPayload) => void;
		onCreateBundle: (threadIds: string[]) => void;
		onEditBundle: (bundleId: string, threadIds: string[], mergeBundleIds: string[]) => void;
		onArchiveBundle: (bundleId: string) => void;
		onOpenLaterPickerForBundle: (payload: BundleLaterPickerPayload) => void;
		onOpenLabelPickerForBundle: (payload: BundleLaterPickerPayload) => void;
		onUngroup: (bundleId: string) => void;
		onDebugGrouping: (item: ThreadRowItem) => void;
	}): ThreadListIsland;
}

export function createIslandManager({
	frontendApi,
	groupingRulesApi,
	groupingRulesRoot,
	groupingRulesDebugRoot,
	labelPickerRoot,
	laterPickerRoot,
	senderRuleRoot,
	threadListRoot,
	waitingChangesRoot,
	onUndoWaitingChange,
	hideSettingsModal,
	hideLabelPicker,
	hideLaterPicker,
	showGroupingRulesDebugModal,
	hideGroupingRulesDebugModal,
	showSenderRuleModal,
	hideSenderRuleModal,
	threadActionController,
	getLabels,
	updateUiWithThreadsFromServer,
	messengerGetter,
	reportAsyncError,
	onArchiveThread,
	onDeleteThread,
	onMarkThreadAsSpam,
	onNoReplyNeeded,
	onOpenLaterPickerForThread,
	onOpenLabelPickerForThread,
	onOpenThread,
	onSetStarred,
	onCreateBundle,
	onEditBundle,
	onArchiveBundle,
	onGroupingRulesSaved,
	onOpenLaterPickerForBundle,
	onOpenLabelPickerForBundle,
	onMoveBundle,
	onUngroup,
	onDebugGrouping,
	onAddSenderRule,
}: {
	frontendApi: FrontendApi;
	groupingRulesApi: GroupingRulesApi;
	groupingRulesRoot: Element | null;
	groupingRulesDebugRoot: Element | null;
	labelPickerRoot: Element | null;
	laterPickerRoot: Element | null;
	senderRuleRoot: Element | null;
	threadListRoot: Element | null;
	waitingChangesRoot: Element | null;
	onUndoWaitingChange(id: string): void;
	hideSettingsModal(): void;
	hideLabelPicker(): void;
	hideLaterPicker(): void;
	showGroupingRulesDebugModal(): void;
	hideGroupingRulesDebugModal(): void;
	showSenderRuleModal(): void;
	hideSenderRuleModal(): void;
	threadActionController: ThreadActionController;
	getLabels(): LabelData[];
	updateUiWithThreadsFromServer(messenger: MsgHandle): Promise<void>;
	messengerGetter(): Messenger;
	reportAsyncError(error: unknown): void;
	onArchiveThread(threadId: string): void;
	onDeleteThread(threadId: string): void;
	onMarkThreadAsSpam(threadId: string): void;
	onNoReplyNeeded(payload: NoReplyNeededPayload): void;
	onOpenLaterPickerForThread(payload: LaterPickerPayload): void;
	onOpenLabelPickerForThread(payload: LaterPickerPayload): void;
	onOpenThread(payload: ThreadOpenPayload): void;
	onSetStarred(payload: SetStarredPayload): void;
	onCreateBundle(threadIds: string[]): void;
	onEditBundle(bundleId: string, threadIds: string[], mergeBundleIds: string[]): void;
	onArchiveBundle(bundleId: string): void;
	onGroupingRulesSaved?(): Promise<void>;
	onOpenLaterPickerForBundle(payload: BundleLaterPickerPayload): void;
	onOpenLabelPickerForBundle(payload: BundleLaterPickerPayload): void;
	onMoveBundle(bundleId: string, labelId: string, seen: SeenBundle): Promise<void>;
	onUngroup(bundleId: string): void;
	onDebugGrouping(item: ThreadRowItem): void;
	onAddSenderRule(senderEmail: string): void;
}) {
	let groupingRulesIsland: GroupingRulesIsland | null = null;
	let groupingRulesDebugIsland: GroupingRulesDebugIsland | null = null;
	let labelPickerIsland: LabelPickerIsland | null = null;
	let laterPickerIsland: LaterPickerIsland | null = null;
	let senderRuleIsland: SenderRuleIsland | null = null;
	let threadListIsland: ThreadListIsland | null = null;
	let waitingChangesIsland: WaitingChangesIsland | null = null;

	function buildLabelPickerLabels(): LabelData[] {
		return filterSelectableLabels(getLabels()).map(function(label) {
			return {
				...label,
				hue: typeof label.name === 'string' ? (label.name.hashCode() % 360) : 0
			};
		});
	}

	function createLaterPickerNotify(): { error: (message: string) => void } {
		return {
			error: function(message: string) {
				messengerGetter().error(message);
			}
		};
	}

	function createLabelPickerNotify(): { error: (message: string) => void } {
		return {
			error: function(message: string) {
				messengerGetter().error(message);
			}
		};
	}

	/** Reloads the saved rules and re-groups the thread list against them. */
	function refreshAfterGroupingRulesSaved(): void {
		Promise.resolve(onGroupingRulesSaved?.()).catch(reportAsyncError);
		updateUiWithThreadsFromServer(
			messengerGetter().info('Refreshing threads from cache...')
		).catch(reportAsyncError);
	}

	function ensureGroupingRulesIsland(): IslandState<GroupingRulesIsland> | null {
		if (groupingRulesIsland) {
			return {
				instance: groupingRulesIsland,
				wasCreated: false
			};
		}
		if (!groupingRulesRoot) {
			return null;
		}
		if (typeof frontendApi.mountGroupingRulesSettings !== 'function') {
			return null;
		}
		groupingRulesIsland = frontendApi.mountGroupingRulesSettings({
			container: groupingRulesRoot,
			api: groupingRulesApi,
			onSaved: function() {
				hideSettingsModal();
				refreshAfterGroupingRulesSaved();
			}
		});
		return {
			instance: groupingRulesIsland,
			wasCreated: true
		};
	}

	function ensureGroupingRulesDebugIsland(): IslandState<GroupingRulesDebugIsland> | null {
		if (groupingRulesDebugIsland) {
			return {
				instance: groupingRulesDebugIsland,
				wasCreated: false
			};
		}
		if (!groupingRulesDebugRoot) {
			return null;
		}
		if (typeof frontendApi.mountGroupingRulesDebugIsland !== 'function') {
			return null;
		}
		groupingRulesDebugIsland = frontendApi.mountGroupingRulesDebugIsland({
			container: groupingRulesDebugRoot,
			showModal: showGroupingRulesDebugModal,
			hideModal: hideGroupingRulesDebugModal,
		});
		return {
			instance: groupingRulesDebugIsland,
			wasCreated: true
		};
	}

	function ensureSenderRuleIsland(): IslandState<SenderRuleIsland> | null {
		if (senderRuleIsland) {
			return {
				instance: senderRuleIsland,
				wasCreated: false
			};
		}
		if (!senderRuleRoot) {
			return null;
		}
		if (typeof frontendApi.mountSenderRulePicker !== 'function') {
			return null;
		}
		senderRuleIsland = frontendApi.mountSenderRulePicker({
			container: senderRuleRoot,
			api: groupingRulesApi,
			showModal: showSenderRuleModal,
			hideModal: hideSenderRuleModal,
			onSaved: refreshAfterGroupingRulesSaved,
		});
		return {
			instance: senderRuleIsland,
			wasCreated: true
		};
	}

	function ensureLaterPickerIsland(): IslandState<LaterPickerIsland> | null {
		if (laterPickerIsland) {
			return {
				instance: laterPickerIsland,
				wasCreated: false
			};
		}
		if (!laterPickerRoot) {
			return null;
		}
		if (typeof frontendApi.mountLaterPickerIsland !== 'function') {
			return null;
		}
		laterPickerIsland = frontendApi.mountLaterPickerIsland({
			container: laterPickerRoot,
			notify: createLaterPickerNotify(),
			onDismiss: hideLaterPicker,
		});
		return {
			instance: laterPickerIsland,
			wasCreated: true
		};
	}

	function ensureLabelPickerIsland(): IslandState<LabelPickerIsland> | null {
		if (labelPickerIsland) {
			return {
				instance: labelPickerIsland,
				wasCreated: false
			};
		}
		if (!labelPickerRoot) {
			return null;
		}
		if (typeof frontendApi.mountLabelPickerIsland !== 'function') {
			return null;
		}
		labelPickerIsland = frontendApi.mountLabelPickerIsland({
			container: labelPickerRoot,
			notify: createLabelPickerNotify(),
			onDismiss: hideLabelPicker,
			onMoveThread: function(threadId, labelId, seen) {
				return threadActionController.moveThreadToLabel(threadId, labelId, seen);
			},
			onMoveBundle: function(bundleId, labelId, seen) {
				return onMoveBundle(bundleId, labelId, seen);
			},
		});
		return {
			instance: labelPickerIsland,
			wasCreated: true
		};
	}

	function ensureThreadListIsland(): IslandState<ThreadListIsland> | null {
		if (threadListIsland) {
			return {
				instance: threadListIsland,
				wasCreated: false
			};
		}
		if (!threadListRoot) {
			return null;
		}
		if (typeof frontendApi.mountThreadListIsland !== 'function') {
			return null;
		}
		threadListIsland = frontendApi.mountThreadListIsland({
			container: threadListRoot,
			onAddSenderRule: onAddSenderRule,
			onArchive: onArchiveThread,
			onDelete: onDeleteThread,
			onMarkSpam: onMarkThreadAsSpam,
			onNoReplyNeeded: onNoReplyNeeded,
			onOpenLaterPicker: onOpenLaterPickerForThread,
			onOpenLabelPicker: onOpenLabelPickerForThread,
			onOpenThread: onOpenThread,
			onSetStarred: onSetStarred,
			onCreateBundle: onCreateBundle,
			onEditBundle: onEditBundle,
			onArchiveBundle: onArchiveBundle,
			onOpenLaterPickerForBundle: onOpenLaterPickerForBundle,
			onOpenLabelPickerForBundle: onOpenLabelPickerForBundle,
			onUngroup: onUngroup,
			onDebugGrouping: onDebugGrouping,
		});
		return {
			instance: threadListIsland,
			wasCreated: true
		};
	}

	function ensureWaitingChangesIsland(): IslandState<WaitingChangesIsland> | null {
		if (waitingChangesIsland) {
			return {
				instance: waitingChangesIsland,
				wasCreated: false
			};
		}
		if (!waitingChangesRoot || typeof frontendApi.mountWaitingChangesIsland !== 'function') {
			return null;
		}
		waitingChangesIsland = frontendApi.mountWaitingChangesIsland({
			container: waitingChangesRoot,
			onUndo: onUndoWaitingChange,
		});
		return {
			instance: waitingChangesIsland,
			wasCreated: true
		};
	}

	function clearThreadList() {
		var islandState = ensureThreadListIsland();
		if (islandState) {
			islandState.instance.setView({ groups: [], listedThreadIds: new Set() }, new Set(), true);
		}
	}

	return {
		buildLabelPickerLabels,
		clearThreadList,
		ensureGroupingRulesIsland,
		ensureGroupingRulesDebugIsland,
		ensureLabelPickerIsland,
		ensureLaterPickerIsland,
		ensureSenderRuleIsland,
		ensureThreadListIsland,
		ensureWaitingChangesIsland,
	};
}
