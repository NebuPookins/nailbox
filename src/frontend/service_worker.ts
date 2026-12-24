/*
 * The service worker's entry point, served as /service-worker.js. It only wires
 * events to offline_page.ts.
 */
import {createOfflinePage} from './offline_page.js';

// TypeScript's "webworker" lib clashes with "DOM", which the rest of the project
// needs, so only what is used here is declared.
interface ExtendableEvent extends Event {
	waitUntil(work: Promise<unknown>): void;
}

interface FetchEvent extends ExtendableEvent {
	readonly request: Request;
	respondWith(response: Promise<Response>): void;
}

interface ServiceWorkerScope {
	readonly location: {readonly origin: string};
	readonly clients: {claim(): Promise<void>};
	skipWaiting(): Promise<void>;
	addEventListener(type: 'install' | 'activate', listener: (event: ExtendableEvent) => void): void;
	addEventListener(type: 'fetch', listener: (event: FetchEvent) => void): void;
}

declare const self: ServiceWorkerScope;

const offlinePage = createOfflinePage({
	origin: self.location.origin,
	fetch: (input, init) => fetch(input, init),
	caches,
	delay: (milliseconds) => new Promise<void>((resolve) => { setTimeout(resolve, milliseconds); }),
	// A lock of the browser's, as an old and a new worker can be saving at once.
	lock: (task) => navigator.locks.request('nailbox-page', task),
	logger: console,
});

self.addEventListener('install', (event) => {
	event.waitUntil(Promise.all([
		self.skipWaiting().catch((error: unknown) => {
			console.error('Service worker: skipWaiting failed.', error);
		}),
		offlinePage.install(),
	]));
});

self.addEventListener('activate', (event) => {
	event.waitUntil(self.clients.claim().catch((error: unknown) => {
		console.error('Service worker: claiming the open pages failed.', error);
	}));
});

self.addEventListener('fetch', (event) => {
	const handling = offlinePage.handle(event.request);
	if (handling === null) {
		return;
	}
	event.respondWith(handling.response);
	event.waitUntil(handling.background);
});
