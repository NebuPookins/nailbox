import { createAppApi, createGroupingRulesApi } from './api.js';
import type { ApiConnection, AppApi, GroupingRulesApi, HideUntilValue } from './api.js';
import type { EmailSummaryResponse } from './api.js';
import { mountAuthShellIsland } from './auth_shell_island.js';
import { mountGroupingRulesIsland } from './grouping_rules_island.js';
import { mountGroupingRulesDebugIsland } from './grouping_rules_debug_island.js';
import { mountLabelPickerIsland } from './label_picker_island.js';
import { mountLaterPickerIsland } from './later_picker_island.js';
import { mountSenderRuleIsland, type SenderRuleIsland } from './sender_rule_island.js';
import { mountWaitingChangesIsland, type WaitingChangesIsland } from './waiting_changes_island.js';
import { mountThreadListIsland } from './thread_list_island.js';
import { mountThreadViewerIsland } from './thread_viewer_island.js';
import type { ThreadViewerAdapter } from './thread_viewer_island.js';
import type { SeenBundle, SeenThread } from './seen_thread.js';
import type { RenderMode, SenderRenderModes, TrustedImageSenders } from '../server/types/config.js';
import type { Notify } from './island_manager.js';
import type { NoReplyNeededPayload, SetStarredPayload, ThreadOpenPayload } from './thread_grouping.js';
import type { ThreadRowItem } from '../shared/types/thread.js';
import type { ThreadListView } from '../shared/mailbox.js';
import type { GroupingRulesConfig } from '../shared/types/grouping_rules.js';
import type { GroupingRulesDebugIsland } from './grouping_rules_debug_island.js';

export function mountGroupingRulesSettings({ container, api, onSaved }: {
	container: Element;
	api: GroupingRulesApi;
	onSaved?: () => void;
}) {
	return mountGroupingRulesIsland({
		container,
		api,
		onSaved,
	});
}

export function mountSenderRulePicker({ container, api, showModal, hideModal, onSaved }: {
	container: Element;
	api: GroupingRulesApi;
	showModal: () => void;
	hideModal: () => void;
	onSaved: () => void;
}): SenderRuleIsland {
	return mountSenderRuleIsland({
		api,
		container,
		showModal,
		hideModal,
		onSaved,
	});
}

interface FrontendApi {
	createAppApi(connection: ApiConnection, account?: string | null): AppApi;
	createGroupingRulesApi(connection: ApiConnection): GroupingRulesApi;
	mountAuthShellIsland(opts: {
		statusContainer: Element;
		authControlsContainer: Element;
		onDisconnect: () => void;
		onRefreshNow: () => void;
	}): {
		setConnectedLoading(opts?: { emailAddress?: string | null }): void;
		setDisconnected(message?: string | null): void;
		setError(): void;
		setThreadListState(isEmpty: boolean): void;
		showThreadListState(isEmpty: boolean): void;
		setSetupNeeded(message?: string | null): void;
		setUnreachable(): void;
		setSignInExpired(signInExpired: boolean): void;
	};
	mountGroupingRulesIsland(opts: {
		api: GroupingRulesApi;
		container: Element;
		onSaved?: () => void;
	}): {
		refresh(): void;
		unmount(): void;
	};
	mountGroupingRulesSettings(opts: {
		container: Element;
		api: GroupingRulesApi;
		onSaved?: () => void;
	}): {
		refresh(): void;
		unmount(): void;
	};
	mountLabelPickerIsland(opts: {
		container: Element;
		notify?: Notify;
		onDismiss?: () => void;
		onMoveThread?: (threadId: string, labelId: string, seen: SeenThread | null) => Promise<{ ok: boolean } | undefined>;
		onMoveBundle?: (bundleId: string, labelId: string, seen: SeenBundle) => Promise<void>;
	}): {
		clear(): void;
		open(opts: { labels?: Array<{ id: string; name: string; type: 'system' | 'user'; hue?: number }>; threadId?: string | null; seen: SeenThread | null }): void;
		openForBundle(opts: { labels?: Array<{ id: string; name: string; type: 'system' | 'user'; hue?: number }>; bundleId: string; seen: SeenBundle }): void;
		setLabels(labels: Array<{ id: string; name: string; type: 'system' | 'user'; hue?: number }>): void;
		unmount(): void;
	};
	mountLaterPickerIsland(opts: {
		container: Element;
		notify?: Notify;
		onDismiss?: () => void;
	}): {
		clear(): void;
		open(opts: { onHideThread: (threadId: string, hideUntil: HideUntilValue) => Promise<void>; threadId: string }): void;
		openForBundle(opts: { bundleId: string; onHideBundle: (bundleId: string, hideUntil: HideUntilValue) => Promise<void> }): void;
		unmount(): void;
	};
	mountGroupingRulesDebugIsland(opts: {
		container: Element;
		showModal: () => void;
		hideModal: () => void;
	}): GroupingRulesDebugIsland;
	mountSenderRulePicker(opts: {
		container: Element;
		api: GroupingRulesApi;
		showModal: () => void;
		hideModal: () => void;
		onSaved: () => void;
	}): SenderRuleIsland;
	mountWaitingChangesIsland(opts: { container: Element; onUndo: (id: string) => void }): WaitingChangesIsland;
	mountThreadListIsland(opts: {
		container: Element;
		onAddSenderRule: (senderEmail: string) => void;
		onArchive: (threadId: string) => void;
		onArchiveBundle: (bundleId: string) => void;
		onCreateBundle: (threadIds: string[]) => void;
		onDebugGrouping: (item: ThreadRowItem) => void;
		onDelete: (threadId: string) => void;
		onEditBundle: (bundleId: string, threadIds: string[], mergeBundleIds: string[]) => void;
		onMarkSpam: (threadId: string) => void;
		onNoReplyNeeded: (payload: NoReplyNeededPayload) => void;
		onOpenLabelPicker: (payload: { threadId: string; subject: string }) => void;
		onOpenLabelPickerForBundle: (payload: { bundleId: string }) => void;
		onOpenLaterPicker: (payload: { threadId: string; subject: string }) => void;
		onOpenLaterPickerForBundle: (payload: { bundleId: string }) => void;
		onOpenThread: (payload: ThreadOpenPayload) => void;
		onSetStarred: (payload: SetStarredPayload) => void;
		onUngroup: (bundleId: string) => void;
	}): {
		setView(view: ThreadListView, pendingStarThreadIds: ReadonlySet<string>, animateRemovals: boolean): void;
		setLabels(labels: Array<{ id: string; name: string }>): void;
	};
	mountThreadViewerIsland(opts: {
		container: Element;
		getEmailAddress: () => string | null;
		hideModal: () => void;
		onAddSenderRule: (senderEmail: string) => void;
		onArchiveThread: (opts: { threadId: string | null; seen: SeenThread | null; hideModal: () => void }) => Promise<void>;
		onDeleteThread: (opts: { threadId: string | null; seen: SeenThread | null; hideModal: () => void }) => Promise<void>;
		onMarkThreadAsSpam: (opts: { threadId: string | null; seen: SeenThread | null; hideModal: () => void }) => Promise<void>;
		onNotARealReply: (opts: { threadId: string | null; seen: SeenThread | null; replyMessageIds: readonly string[]; hideModal: () => void }) => Promise<void>;
		onDownloadAttachment: (opts: { messageId: string; attachmentId: string; attachmentName: string }) => Promise<void>;
		onOpenLabelPicker: (opts: { threadId: string | null; subject: string; seen: SeenThread | null; hideThreadViewer: () => void }) => void;
		onOpenLaterPicker: (opts: { threadId: string | null; subject: string; seen: SeenThread | null; hideModal: () => void }) => void;
		onReplyAll: (opts: { body: string; threadId: string | null; inReplyTo: string | null; emailAddress: string | null; clearReply: () => void; hideModal: () => void }) => Promise<void>;
		onViewOnGmail: (opts: { threadId: string | null }) => void;
		loadSenderRenderModes: () => Promise<SenderRenderModes>;
		saveSenderRenderMode: (senderEmail: string, mode: RenderMode) => Promise<void>;
		loadTrustedImageSenders: () => Promise<TrustedImageSenders>;
		saveTrustedImageSender: (senderEmail: string) => Promise<void>;
		summarizeMessage: (threadId: string, messageId: string) => Promise<EmailSummaryResponse>;
		refuseWhileOffline: () => boolean;
		isOffline: () => boolean;
		reportError: (error: Error) => void;
		showModal: () => void;
	}): {
		clear(): void;
		getThreadId(): string | null;
		getSeen(): SeenThread | null;
		isInInbox(): boolean;
		open(threadSummary: Partial<ThreadOpenPayload>): ThreadViewerAdapter;
		restoreSettings(saved: { senderRenderModes: SenderRenderModes | null; trustedImageSenders: TrustedImageSenders | null }): void;
		reloadSettings(): void;
	};
}

const frontendApi: FrontendApi = {
	createAppApi,
	createGroupingRulesApi,
	mountAuthShellIsland,
	mountGroupingRulesDebugIsland,
	mountGroupingRulesIsland,
	mountGroupingRulesSettings,
	mountLabelPickerIsland,
	mountLaterPickerIsland,
	mountSenderRulePicker,
	mountThreadListIsland,
	mountThreadViewerIsland,
	mountWaitingChangesIsland,
};

export default frontendApi;
