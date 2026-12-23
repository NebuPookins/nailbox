import type { NoReplyNeededPayload, ThreadOpenPayload } from './thread_grouping.js';
import type { BundleSummaryDto } from '../shared/types/thread.js';
import type { SeenThread } from './seen_thread.js';

interface ThreadActionController {
	seenInList(threadId: string): SeenThread | null;
	deleteThread(threadId: string, seen: SeenThread | null): Promise<unknown>;
	archiveThread(threadId: string, seen: SeenThread | null): Promise<unknown>;
	markThreadAsSpam(threadId: string, seen: SeenThread | null): Promise<unknown>;
	markNoReplyNeeded(payload: NoReplyNeededPayload): Promise<unknown>;
	archiveBundle(bundleId: string): Promise<unknown>;
	deleteBundle(bundleId: string): Promise<unknown>;
}

interface ThreadViewerController {
	openThread(options: unknown): Promise<void>;
}

interface ThreadPayload {
	threadId: string;
	subject: string;
}

type ThreadViewPayload = Partial<ThreadOpenPayload>;

export function createThreadListController({
	openLabelPicker,
	openLaterPicker,
	openLaterPickerForBundle,
	openThreadViewer,
	reportError,
	threadActionController,
	threadViewerController,
}: {
	openLabelPicker(threadSummary: ThreadPayload): void;
	openLaterPicker(threadId: string, subject: string): void;
	openLaterPickerForBundle(bundleSummary: BundleSummaryDto): void;
	openThreadViewer(threadSummary: ThreadViewPayload): unknown;
	reportError(error: unknown): void;
	threadActionController: ThreadActionController;
	threadViewerController: ThreadViewerController;
}) {
	return {
		async deleteThread(threadId: string) {
			try {
				await threadActionController.deleteThread(threadId, threadActionController.seenInList(threadId));
			} catch (error) {
				reportError(error);
			}
		},

		async archiveThread(threadId: string) {
			try {
				await threadActionController.archiveThread(threadId, threadActionController.seenInList(threadId));
			} catch (error) {
				reportError(error);
			}
		},

		async markThreadAsSpam(threadId: string) {
			try {
				await threadActionController.markThreadAsSpam(threadId, threadActionController.seenInList(threadId));
			} catch (error) {
				reportError(error);
			}
		},

		async markNoReplyNeeded(payload: NoReplyNeededPayload) {
			try {
				await threadActionController.markNoReplyNeeded(payload);
			} catch (error) {
				reportError(error);
			}
		},

		async archiveBundle(bundleId: string) {
			try {
				await threadActionController.archiveBundle(bundleId);
			} catch (error) {
				reportError(error);
			}
		},

		async ungroup(bundleId: string) {
			try {
				await threadActionController.deleteBundle(bundleId);
			} catch (error) {
				reportError(error);
			}
		},

		openLabelPicker(threadSummary: ThreadPayload) {
			openLabelPicker(threadSummary);
		},

		openLaterPicker(threadSummary: ThreadPayload) {
			openLaterPicker(threadSummary.threadId, threadSummary.subject);
		},

		openLaterPickerForBundle(bundleSummary: BundleSummaryDto) {
			openLaterPickerForBundle(bundleSummary);
		},

		async openThread(threadSummary: ThreadViewPayload) {
			try {
				await threadViewerController.openThread(openThreadViewer(threadSummary));
			} catch (error) {
				reportError(error);
			}
		},
	};
}
