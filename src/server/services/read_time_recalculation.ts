import util from 'node:util';

import type {ReadTimeRecalculationRepository} from '../repositories/read_time_recalculation_repository.js';
import {READ_TIME_VERSION} from './thread_service.js';

/**
 * Stored reading times are only computed when a thread is saved, and unchanged
 * threads aren't saved again. This recalculates every cached thread's once, in
 * the background. A pass that is stopped, or in which any thread fails, starts
 * over at the next launch.
 */
export function startReadTimeRecalculation({
	listThreadIds,
	logger,
	notifyThreadsChanged,
	recalculateReadTimes,
	stateRepository,
}: {
	listThreadIds(): Promise<string[]>;
	logger?: {error(message: string): void; info(message: string): void};
	notifyThreadsChanged(reason: string): void;
	recalculateReadTimes(threadId: string): Promise<boolean>;
	stateRepository: ReadTimeRecalculationRepository;
}) {
	const stopRequest = new AbortController();

	async function run(): Promise<void> {
		if (await stateRepository.load() === READ_TIME_VERSION) {
			return;
		}
		const threadIds = await listThreadIds();
		logger?.info(`Recalculating the reading times of ${threadIds.length} cached thread(s).`);
		let changed = 0;
		let failed = 0;
		// One at a time, so that requests aren't slowed down.
		for (const [examined, threadId] of threadIds.entries()) {
			if (stopRequest.signal.aborted) {
				logger?.info(`Stopped recalculating reading times early (examined ${examined} of ${threadIds.length}, changed ${changed}, failed ${failed}). Will start over at the next launch.`);
				return;
			}
			try {
				if (await recalculateReadTimes(threadId)) {
					changed += 1;
				}
			} catch (error) {
				// Carries on, so a thread that always fails can't keep the rest from being corrected.
				failed += 1;
				logger?.error(`Couldn't recalculate the reading times of thread ${threadId}: ${util.inspect(error)}`);
			}
		}
		logger?.info(`Recalculated reading times: examined ${threadIds.length} thread(s), changed ${changed}, failed ${failed}.`);
		if (changed > 0) {
			notifyThreadsChanged('read-times-recalculated');
		}
		if (failed > 0) {
			logger?.error(`Not recording the recalculation as done, as ${failed} thread(s) failed. Will start over at the next launch.`);
			return;
		}
		await stateRepository.save(READ_TIME_VERSION);
	}

	const done = run().catch((error) => {
		logger?.error(`Reading time recalculation failed; will start over at the next launch: ${util.inspect(error)}`);
	});

	return {
		done,
		stop(): Promise<void> {
			stopRequest.abort();
			return done;
		},
	};
}
