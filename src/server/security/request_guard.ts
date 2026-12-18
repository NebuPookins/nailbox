import type {IncomingMessage} from 'node:http';
import type {Duplex} from 'node:stream';
import type {NextFunction, Request, RequestHandler, Response} from 'express';

import {normalizeHostname, type RuntimeSettings} from '../settings/runtime_settings.js';

/*
 * Nailbox has no login, so it relies on the network for access control. Two
 * browser-based attacks get around that and are blocked here:
 *  - DNS rebinding: a hostile page resolves its own name to our address. The
 *    Host header then names the hostile site, so we only serve known hosts.
 *  - Cross-site requests: a hostile page makes the user's browser send a
 *    request to us. Browsers label those with an Origin header that doesn't
 *    match our Host.
 */

/** What the guard needs to know about a request. */
export type GuardRequest =
	| {readonly kind: 'http'; readonly method: string; readonly host: string | undefined; readonly origin: string | undefined}
	| {readonly kind: 'websocket'; readonly host: string | undefined; readonly origin: string | undefined};

export type GuardDecision =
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
	try {
		const url = new URL(`http://${raw}`);
		if (url.hostname === '' || url.username !== '' || url.password !== '' || url.pathname !== '/') {
			return undefined;
		}
		return {hostname: normalizeHostname(url.hostname), port: url.port};
	} catch {
		return undefined;
	}
}

/** Parses an Origin header value into host and port, with the scheme's default port filled in. */
function parseOrigin(raw: string): (HostAndPort & {readonly defaultPort: string; readonly effectivePort: string}) | undefined {
	try {
		const url = new URL(raw);
		const defaultPort = DEFAULT_PORTS[url.protocol];
		if (defaultPort === undefined || url.hostname === '') {
			return undefined;
		}
		return {
			hostname: normalizeHostname(url.hostname),
			port: url.port,
			defaultPort,
			effectivePort: url.port === '' ? defaultPort : url.port,
		};
	} catch {
		return undefined;
	}
}

/**
 * Decides whether a request may proceed. The Host check applies to everything;
 * the Origin check applies to WebSocket upgrades and to every HTTP method that
 * can change state. Scheme is deliberately not compared, because TLS ends at a
 * proxy in front of us.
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
	if (!needsOriginCheck || request.origin === undefined) {
		return {kind: 'allow'};
	}
	const origin = parseOrigin(request.origin);
	if (origin === undefined) {
		return {kind: 'reject', status: 403, reason: `Origin "${request.origin}" is not a valid http(s) origin`};
	}
	// A Host without a port means the default port of whatever scheme the browser used.
	const hostEffectivePort = host.port === '' ? origin.defaultPort : host.port;
	if (origin.hostname !== host.hostname || origin.effectivePort !== hostEffectivePort) {
		return {kind: 'reject', status: 403, reason: `Origin "${request.origin}" does not match Host "${request.host}"`};
	}
	return {kind: 'allow'};
}

interface GuardLogger {
	warn(message: string): void;
}

function describeRejection(
	subject: string,
	decision: Extract<GuardDecision, {kind: 'reject'}>,
	request: GuardRequest,
	url: string | undefined,
): string {
	const method = request.kind === 'http' ? request.method : 'WEBSOCKET-UPGRADE';
	return `Rejected ${subject} ${method} ${JSON.stringify(url)} with ${decision.status}: ${decision.reason}`
		+ ` (host=${JSON.stringify(request.host ?? null)}, origin=${JSON.stringify(request.origin ?? null)}).`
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
		};
		const decision = decideRequest(request, settings.allowedHosts);
		if (decision.kind === 'allow') {
			next();
			return;
		}
		logger.warn(describeRejection('request', decision, request, req.originalUrl));
		res.status(decision.status).type('text/plain').send(`${decision.status} ${decision.status === 421 ? 'Misdirected Request' : 'Forbidden'}\n`);
	};
}

const STATUS_LINES: Readonly<Record<421 | 403, string>> = {
	421: '421 Misdirected Request',
	403: '403 Forbidden',
};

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
	logger.warn(describeRejection('WebSocket upgrade', decision, guardRequest, request.url));
	socket.on('error', (error) => logger.warn(`Socket error while rejecting a WebSocket upgrade: ${String(error)}`));
	socket.end(`HTTP/1.1 ${STATUS_LINES[decision.status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
	return false;
}
