export interface ShutdownDependencies {
	logger: {info(message: string): void; warn(message: string): void; error(message: string): void};
	stopBackgroundWork(): Promise<void> | void;
	closeWebSockets(): void;
	closeServer(): Promise<void>;
	waitForPendingWrites(): Promise<void>;
	exit(code?: number): never;
	timeoutMs?: number;
}

/** Coordinates graceful signal shutdown while leaving a second signal as an emergency exit. */
export function createShutdownHandler(dependencies: ShutdownDependencies): (signalDescription: string) => void {
	let shutdownStarted = false;
	const timeoutMs = dependencies.timeoutMs ?? 8_000;

	return (signalDescription: string): void => {
		if (shutdownStarted) {
			dependencies.logger.warn(`Received ${signalDescription} again; exiting immediately.`);
			dependencies.exit(1);
		}
		shutdownStarted = true;
		dependencies.logger.info(`Shutting down from ${signalDescription}; waiting for requests and pending writes...`);
		void (async () => {
			const shutdownWork = (async () => {
				const stoppedBackgroundWork = dependencies.stopBackgroundWork();
				dependencies.closeWebSockets();
				await Promise.all([
					stoppedBackgroundWork,
					dependencies.closeServer(),
					dependencies.waitForPendingWrites().catch((error) => {
						dependencies.logger.error(`Pending write failed during shutdown: ${String(error)}`);
					}),
				]);
			})();
			let timedOut = false;
			await Promise.race([
				shutdownWork,
				new Promise<void>((resolve) => setTimeout(() => {
					timedOut = true;
					resolve();
				}, timeoutMs)),
			]);
			if (timedOut) {
				dependencies.logger.warn(`Shutdown timed out after ${timeoutMs}ms; abandoning active requests or pending writes.`);
			}
			dependencies.exit(0);
		})();
	};
}
