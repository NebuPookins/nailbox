/**
 * Whether a thread is raised depends on the time, and no Gmail change marks
 * the moment a reminder comes due. This checks periodically and tells
 * clients to refetch when a thread has newly been raised.
 */
export function startFollowUpReminderWatcher({
	intervalMs,
	listRaisedThreadIds,
	logger,
	notifyThreadsChanged,
	scheduleInterval = setInterval,
}: {
	intervalMs: number;
	listRaisedThreadIds(): Promise<string[]>;
	logger?: {error(message: string): void};
	notifyThreadsChanged(reason: string): void;
	scheduleInterval?: typeof setInterval;
}) {
	let knownRaised: ReadonlySet<string> | null = null;
	let inFlightCheck: Promise<void> | undefined;

	async function check(): Promise<void> {
		inFlightCheck = checkImpl();
		await inFlightCheck;
	}
	async function checkImpl(): Promise<void> {
		try {
			const raised = new Set(await listRaisedThreadIds());
			const previous = knownRaised;
			const newlyRaised = previous !== null && [...raised].some((threadId) => !previous.has(threadId));
			knownRaised = raised;
			if (newlyRaised) {
				notifyThreadsChanged('follow-up-raised');
			}
		} catch (error) {
			logger?.error(`Follow-up reminder check failed: ${String(error)}`);
		}
	}

	const intervalId = scheduleInterval(() => {
		void check();
	}, intervalMs);
	return {check, intervalId, async stop(): Promise<void> { clearInterval(intervalId); await inFlightCheck; }};
}
