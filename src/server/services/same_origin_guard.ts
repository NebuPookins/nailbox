import type {NextFunction, Request, Response} from 'express';

import type {Logger} from '../../../helpers/logger.js';

// Methods browsers let any page send without asking the server first, and
// which no route uses to change anything.
const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

// Sec-Fetch-Site values that mean the request didn't come from another site's
// page: from one of our own pages, or typed/bookmarked by the user. Notably
// not 'same-site', which covers any other port on localhost.
const OWN_FETCH_SITES: ReadonlySet<string> = new Set(['same-origin', 'none']);

/** The parts of a request that say where it came from. */
export interface RequestProvenance {
	readonly method: string;
	readonly secFetchSite: string | undefined;
	readonly origin: string | undefined;
	readonly host: string | undefined;
}

function hostOf(origin: string): string | undefined {
	try {
		return new URL(origin).host;
	} catch {
		// E.g. the opaque origin "null" of sandboxed iframes and data: URLs.
		return undefined;
	}
}

/**
 * Whether a request that may change something was sent by another site's
 * page, e.g. a form on a malicious site posting to /api/threads/messages/send
 * (urlencoded bodies need no CORS preflight). Sec-Fetch-Site is preferred, as
 * the browser computes it and proxies don't rewrite it; Origin is the fallback
 * for older browsers. Requests carrying neither don't come from a browser page
 * (curl, scripts) and are allowed.
 */
export function isCrossSiteWrite({method, secFetchSite, origin, host}: RequestProvenance): boolean {
	if (SAFE_METHODS.has(method)) {
		return false;
	}
	if (secFetchSite !== undefined) {
		return !OWN_FETCH_SITES.has(secFetchSite);
	}
	if (origin !== undefined) {
		return host === undefined || hostOf(origin) !== host;
	}
	return false;
}

/** Express middleware answering 403 to every cross-site write (see isCrossSiteWrite). */
export function rejectCrossSiteWrites(logger: Pick<Logger, 'warn'>) {
	return function(req: Request, res: Response, next: NextFunction): void {
		const provenance: RequestProvenance = {
			method: req.method,
			secFetchSite: req.get('Sec-Fetch-Site'),
			origin: req.get('Origin'),
			host: req.get('Host'),
		};
		if (isCrossSiteWrite(provenance)) {
			logger.warn(`Rejected cross-site ${req.method} ${req.path} (Sec-Fetch-Site: ${provenance.secFetchSite}, Origin: ${provenance.origin}).`);
			res.sendStatus(403);
			return;
		}
		next();
	};
}
