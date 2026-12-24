/**
 * Registers the worker that lets the page load offline. The page works without
 * it, so failures are only logged.
 *
 * @param container navigator.serviceWorker, which browsers leave undefined
 * outside https and localhost.
 */
export async function registerServiceWorker(
	container: Pick<ServiceWorkerContainer, 'register'> | undefined,
): Promise<void> {
	if (container === undefined) {
		console.warn('No service worker support (it needs https or localhost), so the page won\'t load offline.');
		return;
	}
	try {
		await container.register('/service-worker.js');
	} catch (error) {
		console.error('Failed to register /service-worker.js, so the page won\'t load offline.', error);
	}
}
