/*
 * What the service worker does so that the inbox page loads, e.g. from an
 * iPhone's Home Screen, when the server can't be reached. Only the page and its
 * files are kept, never mail: every other request is left to the browser.
 *
 * The saved page must never be without its files, or it opens blank when
 * offline. So it is only replaced once all the files of the new one are cached.
 */

const CACHE_NAME = 'nailbox-page';
/** Written by scripts/build_frontend.mjs: the built files the page needs. */
const FILE_LIST_PATH = '/public/assets/offline_files.json';
/** Files whose names carry no content hash, so a cached copy may be outdated. */
const UNHASHED_FILES: readonly string[] = [
	'/public/favicon.png',
	'/public/app.webmanifest',
	'/public/app-icon-192.png',
	'/public/app-icon-512.png',
	'/public/apple-touch-icon.png',
];
/** How long to wait for the server before showing the saved page. */
export const SLOW_NETWORK_MS = 2000;

/** The part of the DOM's Cache used here. */
export interface PageCache {
	match(url: string, options?: {ignoreSearch?: boolean}): Promise<Response | undefined>;
	put(url: string, response: Response): Promise<void>;
	delete(url: string): Promise<boolean>;
	keys(): Promise<ReadonlyArray<{readonly url: string}>>;
}

export interface OfflinePageDependencies {
	readonly origin: string;
	readonly fetch: (input: Request | string, init?: RequestInit) => Promise<Response>;
	readonly caches: {open(name: string): Promise<PageCache>};
	readonly delay: (milliseconds: number) => Promise<void>;
	/** Runs tasks one at a time, so that two savings can't undo each other. */
	readonly lock: (task: () => Promise<void>) => Promise<void>;
	readonly logger: Pick<Console, 'info' | 'warn' | 'error'>;
}

export interface Handling {
	readonly response: Promise<Response>;
	/** Work that outlives the response; the worker must be kept alive for it. */
	readonly background: Promise<void>;
}

type Outcome =
	| {readonly kind: 'answered'; readonly response: Response}
	| {readonly kind: 'failed'; readonly error: unknown}
	| {readonly kind: 'slow'};

function isStringList(value: unknown): value is readonly string[] {
	return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

export function createOfflinePage({origin, fetch, caches, delay, lock, logger}: OfflinePageDependencies) {
	const absolute = (path: string): string => new URL(path, origin).href;
	const pageUrl = absolute('/');

	/** A cache that can't be read counts as empty, so the network still works. */
	async function cached(url: string, options?: {ignoreSearch?: boolean}): Promise<Response | undefined> {
		try {
			return await (await caches.open(CACHE_NAME)).match(url, options);
		} catch (error) {
			logger.error(`Offline page: failed to read ${url} from the cache.`, error);
			return undefined;
		}
	}

	async function downloadInto(cache: PageCache, url: string): Promise<void> {
		const response = await fetch(url);
		if (!response.ok) {
			throw new Error(`Downloading ${url} answered ${response.status}.`);
		}
		await cache.put(url, response);
	}

	async function replaceSavedPage(page: Response): Promise<void> {
		const cache = await caches.open(CACHE_NAME);
		const listResponse = await fetch(absolute(FILE_LIST_PATH), {cache: 'no-store'});
		if (!listResponse.ok) {
			throw new Error(`${FILE_LIST_PATH} answered ${listResponse.status}.`);
		}
		const listed: unknown = await listResponse.json();
		if (!isStringList(listed)) {
			throw new Error(`${FILE_LIST_PATH} is not a list of paths: ${JSON.stringify(listed)}`);
		}
		const html = await page.clone().text();
		const referred = listed.filter((path) => /\.(js|css)$/.test(path));
		const unreferred = referred.filter((path) => !html.includes(`"${path}"`));
		if (unreferred.length > 0 || !referred.some((path) => path.endsWith('.js'))) {
			// A deploy happened between loading the page and the list.
			logger.warn(`Offline page: not saved, as the page doesn't match ${FILE_LIST_PATH}.`, {listed, unreferred});
			return;
		}

		const needed = [...listed, ...UNHASHED_FILES].map(absolute);
		const missing = (await Promise.all(needed.map(async (url) => (await cache.match(url) ? [] : [url])))).flat();
		const saved = await cache.match(pageUrl);
		if (missing.length === 0 && saved && await saved.text() === html) {
			return;
		}
		// Waits for every download, so none is still writing once the lock is released.
		const downloads = await Promise.allSettled(missing.map((url) => downloadInto(cache, url)));
		const failures = downloads.flatMap((download) => (download.status === 'rejected' ? [download.reason] : []));
		if (failures.length > 0) {
			throw new AggregateError(failures, `${failures.length} of the page's files failed to download: ${failures.join(' ')}`);
		}
		await cache.put(pageUrl, page);

		const keep = new Set([pageUrl, ...needed]);
		const stale = (await cache.keys()).filter(({url}) => !keep.has(url));
		await Promise.all(stale.map(({url}) => cache.delete(url)));
		logger.info('Offline page: saved.', {files: needed.length, downloaded: missing.length, removed: stale.length});
	}

	async function save(page: Response): Promise<void> {
		try {
			await lock(() => replaceSavedPage(page));
		} catch (error) {
			logger.error('Offline page: failed to save the page; any earlier copy is kept.', error);
		}
	}

	async function savedOrNetworkPage(answer: Promise<Response>): Promise<Response> {
		const saved = await cached(pageUrl);
		if (!saved) {
			return answer;
		}
		const outcome = await Promise.race<Outcome>([
			answer.then(
				(response): Outcome => ({kind: 'answered', response}),
				(error: unknown): Outcome => ({kind: 'failed', error}),
			),
			delay(SLOW_NETWORK_MS).then((): Outcome => ({kind: 'slow'})),
		]);
		switch (outcome.kind) {
			case 'answered':
				if (outcome.response.status < 500) {
					return outcome.response;
				}
				logger.warn(`Offline page: the server answered ${outcome.response.status}; showing the saved page.`);
				return saved;
			case 'failed':
				logger.warn('Offline page: the server can\'t be reached; showing the saved page.', outcome.error);
				return saved;
			case 'slow':
				logger.info(`Offline page: no answer after ${SLOW_NETWORK_MS} ms; showing the saved page.`);
				return saved;
		}
	}

	function handlePage(request: Request): Handling {
		// Copied before the browser can start reading the body.
		const answer = fetch(request).then((response) => ({response, copy: response.ok ? response.clone() : null}));
		return {
			response: savedOrNetworkPage(answer.then(({response}) => response)),
			background: answer.then(
				async ({copy}) => {
					if (copy) {
						await save(copy);
					}
				},
				(error: unknown) => {
					logger.warn(`Offline page: failed to load ${request.url}.`, error);
				},
			),
		};
	}

	/** For a file that may have changed under the same name. */
	async function networkFirst(request: Request): Promise<Response> {
		try {
			const response = await fetch(request);
			if (response.ok) {
				return response;
			}
			logger.warn(`Offline page: ${request.url} answered ${response.status}.`);
			return await cached(request.url, {ignoreSearch: true}) ?? response;
		} catch (error) {
			logger.warn(`Offline page: failed to load ${request.url}.`, error);
			const saved = await cached(request.url, {ignoreSearch: true});
			if (saved) {
				return saved;
			}
			throw error;
		}
	}

	async function cacheFirst(request: Request): Promise<Response> {
		// The stylesheet asks for its fonts with a query string.
		const saved = await cached(request.url, {ignoreSearch: true});
		if (saved) {
			return saved;
		}
		try {
			return await fetch(request);
		} catch (error) {
			logger.warn(`Offline page: failed to load ${request.url}, which isn't cached.`, error);
			throw error;
		}
	}

	/** Saves the page without waiting for a visit, so one online visit is enough. */
	async function install(): Promise<void> {
		try {
			// A redirect (to /setup) must not be saved as the page.
			const page = await fetch(pageUrl, {cache: 'no-store', redirect: 'manual'});
			if (!page.ok) {
				logger.info(`Offline page: not saved on install, as ${pageUrl} answered ${page.status} (${page.type}).`);
				return;
			}
			await save(page);
		} catch (error) {
			logger.error(`Offline page: failed to load ${pageUrl} on install.`, error);
		}
	}

	/** Returns null for a request the browser should handle as if there were no worker. */
	function handle(request: Request): Handling | null {
		const url = new URL(request.url);
		if (request.method !== 'GET' || url.origin !== origin) {
			return null;
		}
		if (request.mode === 'navigate' && url.pathname === '/' && url.search === '') {
			return handlePage(request);
		}
		if (url.pathname.startsWith('/public/')) {
			return {
				response: UNHASHED_FILES.includes(url.pathname) ? networkFirst(request) : cacheFirst(request),
				background: Promise.resolve(),
			};
		}
		return null;
	}

	return {install, handle};
}
