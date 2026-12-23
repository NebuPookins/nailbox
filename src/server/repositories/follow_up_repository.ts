import fileio from '../../../helpers/fileio.js';
import {
	clearNoReplyNeeded,
	ignoreReplies,
	markNoReplyNeeded,
	unignoreReplies,
	type FollowUpState,
} from '../../shared/follow_up.js';
import {normalizeFollowUpState} from '../validation/contracts.js';

const PATH_TO_FOLLOW_UPS = 'data/followUps.json';

export interface FollowUpRepository {
	/** The current choices; a fresh immutable value after every change. */
	read(): FollowUpState;
	markNoReplyNeeded(threadId: string, sentMessageId: string): Promise<void>;
	clearNoReplyNeeded(threadId: string): Promise<void>;
	ignoreReplies(threadId: string, messageIds: readonly string[]): Promise<void>;
	unignoreReplies(threadId: string, messageIds: readonly string[]): Promise<void>;
}

/**
 * Loads the follow-up choices, starting tracking now if this is the first run
 * (so mail sent earlier isn't tracked). Changes apply in memory at once and
 * are saved one at a time, so the file always ends up with the latest state.
 */
export async function loadFollowUpRepository(dependencies: {
	fileioImpl?: Pick<typeof fileio, 'readJsonFromOptionalFile' | 'saveJsonToFile'>;
	path?: string;
	now?: () => number;
} = {}): Promise<FollowUpRepository> {
	const {fileioImpl = fileio, path = PATH_TO_FOLLOW_UPS, now = Date.now} = dependencies;
	const stored = await fileioImpl.readJsonFromOptionalFile(path);
	let state = normalizeFollowUpState(stored, now());

	// saveJsonToFile applies writes to one path in call order. A failed save
	// is undone in memory too (unless a later change already replaced it), so
	// the error the caller reports matches what the list shows.
	async function commit(nextState: FollowUpState): Promise<void> {
		const previousState = state;
		state = nextState;
		try {
			await fileioImpl.saveJsonToFile(nextState, path);
		} catch (error) {
			if (state === nextState) {
				state = previousState;
			}
			throw error;
		}
	}

	// Saved straight away so the start of tracking survives a restart.
	const isFirstRun = typeof stored !== 'object' || stored === null || !('trackingSince' in stored);
	if (isFirstRun) {
		await commit(state);
	}

	return {
		read: () => state,
		markNoReplyNeeded: (threadId, sentMessageId) => commit(markNoReplyNeeded(state, threadId, sentMessageId)),
		clearNoReplyNeeded: (threadId) => commit(clearNoReplyNeeded(state, threadId)),
		ignoreReplies: (threadId, messageIds) => commit(ignoreReplies(state, threadId, messageIds)),
		unignoreReplies: (threadId, messageIds) => commit(unignoreReplies(state, threadId, messageIds)),
	};
}
