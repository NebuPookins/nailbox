import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import { Message } from '../models/message.js';
import { createReadTimeRecalculationRepository } from '../src/server/repositories/read_time_recalculation_repository.js';
import { createThreadRepository } from '../src/server/repositories/thread_repository.js';
import { startReadTimeRecalculation } from '../src/server/services/read_time_recalculation.js';
import { createThreadService } from '../src/server/services/thread_service.js';

const base64 = (text) => Buffer.from(text).toString('base64url');
const firstId = '18c2f0a1b2c3d4e5';
const secondId = '28c2f0a1b2c3d4e5';

// An HTML article of 500 words with a stub text/plain part, stored with the
// reading time counted from the stub.
const outdatedThread = (id) => ({
	id,
	historyId: '100',
	messages: [{
		id: 'm1',
		threadId: id,
		labelIds: ['INBOX'],
		internalDate: '1000',
		payload: {
			headers: [],
			mimeType: 'multipart/alternative',
			body: { size: 0 },
			parts: [
				{ mimeType: 'text/plain', body: { size: 30, data: base64('View this post on the web') } },
				{ mimeType: 'text/html', body: { size: 3000, data: base64(`<p>${'word '.repeat(500)}</p>`) } },
			],
		},
		calculatedTimeToReadSeconds: 2,
	}],
});

// A cache of two outdated threads, with the recalculation wired up as in main.
async function withCache(run) {
	const directory = await mkdtemp(path.join(tmpdir(), 'nailbox-read-times-'));
	try {
		const threadsDirectory = path.join(directory, 'threads');
		const stateRepository = createReadTimeRecalculationRepository({ filePath: path.join(directory, 'marker.json') });
		const threadRepository = createThreadRepository({ threadsDirectory });
		for (const id of [firstId, secondId]) {
			await threadRepository.saveThreadJson(id, outdatedThread(id));
		}
		const threadService = createThreadService({ threadRepository, MessageClass: Message });
		const notifications = [];
		const start = (overrides = {}) => startReadTimeRecalculation({
			listThreadIds: threadRepository.listThreadIds,
			notifyThreadsChanged: (reason) => notifications.push(reason),
			recalculateReadTimes: threadService.recalculateReadTimes,
			stateRepository,
			...overrides,
		});
		const storedTimes = () => Promise.all([firstId, secondId].map(async (id) =>
			(await threadRepository.readThreadJson(id)).messages[0].calculatedTimeToReadSeconds));
		await run({ directory, threadRepository, threadService, notifications, start, storedTimes });
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

test('outdated reading times are corrected, with one notification, and only once', async () => {
	await withCache(async ({ threadRepository, notifications, start, storedTimes }) => {
		await start().done;

		assert.deepEqual(await storedTimes(), [150, 150]);
		assert.equal(notifications.length, 1);

		await threadRepository.saveThreadJson(firstId, { ...outdatedThread(firstId), historyId: '200' });
		await start().done;

		assert.deepEqual(await storedTimes(), [2, 150]);
		assert.equal(notifications.length, 1);
	});
});

test('nothing is notified when no reading time changes', async () => {
	await withCache(async ({ threadService, notifications, start }) => {
		await threadService.recalculateReadTimes(firstId);
		await threadService.recalculateReadTimes(secondId);

		await start().done;

		assert.deepEqual(notifications, []);
	});
});

test('a stopped recalculation runs again next time', async () => {
	await withCache(async ({ threadService, start, storedTimes }) => {
		const started = Promise.withResolvers();
		const released = Promise.withResolvers();
		const stopped = start({
			recalculateReadTimes: async (threadId) => {
				started.resolve();
				await released.promise;
				return threadService.recalculateReadTimes(threadId);
			},
		});
		await started.promise;
		const stopping = stopped.stop();
		released.resolve();
		await stopping;
		assert.deepEqual((await storedTimes()).toSorted((a, b) => a - b), [2, 150]);

		await start().done;

		assert.deepEqual(await storedTimes(), [150, 150]);
	});
});

test('a thread that fails is logged, does not hold up the others, and is retried next time', async () => {
	await withCache(async ({ threadService, notifications, start, storedTimes }) => {
		const errors = [];
		await start({
			// The failing thread comes first.
			listThreadIds: async () => [firstId, secondId],
			logger: { info: () => {}, error: (message) => errors.push(message) },
			recalculateReadTimes: async (threadId) => {
				if (threadId === firstId) {
					throw new Error('unparseable');
				}
				return threadService.recalculateReadTimes(threadId);
			},
		}).done;
		assert.ok(errors.some((message) => message.includes(firstId) && message.includes('unparseable')));
		assert.deepEqual(await storedTimes(), [2, 150]);
		assert.equal(notifications.length, 1);

		await start().done;

		assert.deepEqual(await storedTimes(), [150, 150]);
	});
});

test('a garbled marker does not prevent the recalculation', async () => {
	await withCache(async ({ directory, start, storedTimes }) => {
		await writeFile(path.join(directory, 'marker.json'), 'not json');

		await start().done;

		assert.deepEqual(await storedTimes(), [150, 150]);
	});
});
