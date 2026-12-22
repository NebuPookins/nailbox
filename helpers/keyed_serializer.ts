/**
 * Runs tasks that share a key one at a time, in call order, while tasks with
 * different keys run concurrently. A task still runs if the one before it
 * failed.
 */
export type KeyedSerializer = <T>(key: string, task: () => Promise<T>) => Promise<T>;

export type PendingTaskDrainer = () => Promise<number>;

export function createKeyedSerializer(): KeyedSerializer & {drain: PendingTaskDrainer} {
	const pendingTasksByKey = new Map<string, Promise<unknown>>();
	const serialize = function serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
		const previousTask = pendingTasksByKey.get(key) ?? Promise.resolve();
		const result = previousTask.then(task, task);
		pendingTasksByKey.set(key, result);
		const forgetIfLatest = () => {
			if (pendingTasksByKey.get(key) === result) {
				pendingTasksByKey.delete(key);
			}
		};
		result.then(forgetIfLatest, forgetIfLatest);
		return result;
	};
	serialize.drain = async (): Promise<number> => {
		// Repeat because a task may enqueue another task while shutdown is waiting.
		while (pendingTasksByKey.size > 0) {
			await Promise.allSettled(pendingTasksByKey.values());
		}
		return 0;
	};
	return serialize;
}
