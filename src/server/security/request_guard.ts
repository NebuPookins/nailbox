import type {IncomingMessage} from 'node:http';
import type {Duplex} from 'node:stream';
import type {NextFunction, Request, RequestHandler, Response} from 'express';

import type {Logger} from '../../../helpers/logger.js';
import {normalizeHostname, parseAuthority, type RuntimeSettings} from '../settings/runtime_settings.js';

/*
 * Nailbox has no login, so it relies on the network for access control. Two
 * browser-based attacks get around that and are blocked here:
 *  - DNS rebinding: a hostile page resolves its own name to our address. The
 *    Host header then names the hostile site, so we only serve known hosts.
 *  - Cross-site requests: a hostile page makes the user's browser send a
 *    request to us. Browsers label those with a Sec-Fetch-Site header (HTTP
 *    only) and an Origin header that doesn't match our Host.
 */

/** What the guard needs to know about a request. */
type GuardRequest =
	| {
		readonly kind: 'http';
		readonly method: string;
		readonly host: string | undefined;
		readonly origin: string | undefined;
		/** The Sec-Fetch-Site header, which the browser (not the page) sets. */
		readonly secFetchSite: string | undefined;
	}
	| {readonly kind: 'websocket'; readonly host: string | undefined; readonly origin: string | undefined};

type GuardDecision =
	| {readonly kind: 'allow'}
	| {
		readonly kind: 'reject';
		readonly status: 421 | 403;
		/** Human-readable reason, safe to log. */
		readonly reason: string;
		/** What to do about it, safe to log. */
		readonly hint?: string;
	};

const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);
// Sec-Fetch-Site values that mean the request didn't come from another site's
// page: from one of our own pages, or typed/bookmarked by the user. Notably
// not 'same-site', which covers any other port on localhost.
const OWN_FETCH_SITES: ReadonlySet<string> = new Set(['same-origin', 'none']);
const DEFAULT_PORTS: Readonly<Record<string, string>> = {'http:': '80', 'https:': '443'};

interface HostAndPort {
	readonly hostname: string;
	/** Empty when the header didn't give one. */
	readonly port: string;
}

/** Parses a Host header value. Returns undefined when it is missing or malformed. */
export function parseHostHeader(raw: string | undefined): HostAndPort | undefined {
	if (raw === undefined || raw.trim() === '' || /[\s/\\@?#]/.test(raw)) {
		return undefined;
	}
	return parseAuthority(raw);
}

interface ParsedOrigin {
	readonly hostname: string;
	/** Never empty: the scheme's default when the header didn't give one. */
	readonly port: string;
	/** The default port of the origin's scheme. */
	readonly defaultPort: string;
}

/** Parses an Origin header value. Returns undefined when it isn't a valid http(s) origin. */
function parseOrigin(raw: string): ParsedOrigin | undefined {
	try {
		const url = new URL(raw);
		const defaultPort = DEFAULT_PORTS[url.protocol];
		if (defaultPort === undefined || url.hostname === '') {
			return undefined;
		}
		return {
			hostname: normalizeHostname(url.hostname),
			port: url.port === '' ? defaultPort : url.port,
			defaultPort,
		};
	} catch {
		return undefined;
	}
}

/**
 * Decides whether a request may proceed. The Host check applies to everything;
 * the Sec-Fetch-Site and Origin checks apply to HTTP methods that can change
 * state, and the Origin check also to WebSocket upgrades. The checks are
 * cumulative: a write must pass all that apply, so `Sec-Fetch-Site:
 * same-origin` doesn't excuse a mismatching Origin. Requests with neither
 * header (curl, scripts) are allowed. Scheme is deliberately not compared,
 * because TLS ends at a proxy in front of us.
 */
export function decideRequest(request: GuardRequest, allowedHosts: ReadonlySet<string>): GuardDecision {
	const host = parseHostHeader(request.host);
	if (host === undefined) {
		return {
			kind: 'reject',
			status: 421,
			reason: 'Host header is missing or malformed',
		};
	}
	if (!allowedHosts.has(host.hostname)) {
		return {
			kind: 'reject',
			status: 421,
			reason: `Host "${host.hostname}" is not allowed`,
			hint: `If this is a legitimate name for Nailbox, add it to NAILBOX_ALLOWED_HOSTS (comma-separated hostnames, no ports).`,
		};
	}

	const needsOriginCheck = request.kind === 'websocket' || !SAFE_METHODS.has(request.method.toUpperCase());
	if (!needsOriginCheck) {
		return {kind: 'allow'};
	}
	if (request.kind === 'http' && request.secFetchSite !== undefined && !OWN_FETCH_SITES.has(request.secFetchSite)) {
		return {kind: 'reject', status: 403, reason: `Sec-Fetch-Site "${request.secFetchSite}" is not same-origin or none`};
	}
	if (request.origin === undefined) {
		return {kind: 'allow'};
	}
	const origin = parseOrigin(request.origin);
	if (origin === undefined) {
		return {kind: 'reject', status: 403, reason: `Origin "${request.origin}" is not a valid http(s) origin`};
	}
	// A Host without a port means the default port of whatever scheme the browser used.
	const hostEffectivePort = host.port === '' ? origin.defaultPort : host.port;
	if (origin.hostname !== host.hostname || origin.port !== hostEffectivePort) {
		return {kind: 'reject', status: 403, reason: `Origin "${request.origin}" does not match Host "${request.host}"`,
			hint: 'If this is a legitimate request through a reverse proxy, the proxy must pass the original Host header through unchanged'
				+ ' (nginx: proxy_set_header Host $http_host;), otherwise saving, sending and live updates fail.',
		};
	}
	return {kind: 'allow'};
}

type GuardLogger = Pick<Logger, 'warn'>;

const STATUS_LINES: Readonly<Record<421 | 403, string>> = {
	421: '421 Misdirected Request',
	403: '403 Forbidden',
};

function describeRejection(
	decision: Extract<GuardDecision, {kind: 'reject'}>,
	request: GuardRequest,
	url: string | undefined,
): string {
	const subject = request.kind === 'http' ? `request ${request.method}` : 'WebSocket upgrade';
	const secFetchSite = request.kind === 'http' ? `, sec-fetch-site=${JSON.stringify(request.secFetchSite ?? null)}` : '';
	return `Rejected ${subject} ${JSON.stringify(url)} with ${decision.status}: ${decision.reason}`
		+ ` (host=${JSON.stringify(request.host ?? null)}, origin=${JSON.stringify(request.origin ?? null)}${secFetchSite}).`
		+ (decision.hint === undefined ? '' : ` ${decision.hint}`);
}

/** Express adapter. Mount it before every other middleware. */
export function createRequestGuardMiddleware(
	settings: Pick<RuntimeSettings, 'allowedHosts'>,
	logger: GuardLogger,
): RequestHandler {
	return function requestGuard(req: Request, res: Response, next: NextFunction): void {
		// Raw headers on purpose: X-Forwarded-Host is attacker-controlled and must never decide this.
		const request: GuardRequest = {
			kind: 'http',
			method: req.method,
			host: req.headers.host,
			origin: req.headers.origin,
			secFetchSite: req.get('Sec-Fetch-Site'),
		};
		const decision = decideRequest(request, settings.allowedHosts);
		if (decision.kind === 'allow') {
			next();
			return;
		}
		logger.warn(describeRejection(decision, request, req.originalUrl));
		res.status(decision.status).type('text/plain').send(`${STATUS_LINES[decision.status]}\n`);
	};
}

/**
 * WebSocket adapter. Upgrades bypass Express, so the same decision is applied
 * to the server's `upgrade` event. Returns true when the request may proceed;
 * otherwise it has already answered with an HTTP error and closed the socket.
 */
export function guardUpgrade(
	request: IncomingMessage,
	socket: Duplex,
	settings: Pick<RuntimeSettings, 'allowedHosts'>,
	logger: GuardLogger,
): boolean {
	const guardRequest: GuardRequest = {
		kind: 'websocket',
		host: request.headers.host,
		origin: request.headers.origin,
	};
	const decision = decideRequest(guardRequest, settings.allowedHosts);
	if (decision.kind === 'allow') {
		return true;
	}
	logger.warn(describeRejection(decision, guardRequest, request.url));
	socket.on('error', (error) => logger.warn(`Socket error while rejecting a WebSocket upgrade: ${String(error)}`));
	// end() only half-closes, and HTTP server sockets allow half-open, so destroy once the response is flushed.
	socket.end(
		`HTTP/1.1 ${STATUS_LINES[decision.status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
		() => socket.destroy(),
	);
	return false;
}
