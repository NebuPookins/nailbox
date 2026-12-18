import {z} from 'zod';

/** Hostnames that are always allowed, so health checks and local use keep working. */
const LOOPBACK_HOSTNAMES: readonly string[] = ['localhost', '127.0.0.1', '[::1]'];

export interface RuntimeSettings {
	/** Overrides the `port` in config.json when set. */
	readonly port: number | undefined;
	/** Interface to listen on; undefined means all interfaces. */
	readonly bindHost: string | undefined;
	/** Lower-cased hostnames (no port) that the Host header may name. Always includes loopback. */
	readonly allowedHosts: ReadonlySet<string>;
}

/** A DNS name, an IPv4 address, or a bracketed IPv6 address. No port, scheme, path or wildcard. */
const HOSTNAME_PATTERN = /^(\[[0-9a-f:.]+\]|[a-z0-9]([a-z0-9.-]*[a-z0-9])?)$/;

/** Canonical form used to compare hostnames: lower case, without a trailing root dot. */
export function normalizeHostname(hostname: string): string {
	const lowered = hostname.trim().toLowerCase();
	return lowered.endsWith('.') ? lowered.slice(0, -1) : lowered;
}

/**
 * Parses a bare `host[:port]` authority (a Host header or an allowed-hosts
 * entry) with the URL parser, so every hostname we compare is canonical.
 * Returns undefined when it isn't a plain host with an optional port.
 */
export function parseAuthority(raw: string): {readonly hostname: string; readonly port: string} | undefined {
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

const optionalText = z.string().optional().transform((value) => {
	const trimmed = value?.trim();
	return trimmed === undefined || trimmed === '' ? undefined : trimmed;
});

const portSchema = optionalText.pipe(
	z.string()
		.regex(/^\d+$/, 'must be a whole number')
		.transform(Number)
		.pipe(z.number().int().min(1).max(65535))
		.optional(),
);

const bindHostSchema = optionalText.pipe(
	z.string()
		.regex(/^\S+$/, 'must not contain whitespace')
		.optional(),
);

const allowedHostsSchema = optionalText.pipe(
	z.string()
		.transform((value, ctx) => value
			.split(',')
			.map(normalizeHostname)
			.filter((entry) => entry !== '')
			.flatMap((entry) => {
				const authority = HOSTNAME_PATTERN.test(entry) ? parseAuthority(entry) : undefined;
				if (authority === undefined || authority.port !== '') {
					ctx.addIssue({
						code: 'custom',
						message: `"${entry}" must be a bare hostname such as nailbox.example.ts.net (no scheme, port, path or wildcard)`,
					});
					return [];
				}
				return [authority.hostname];
			}))
		.optional(),
);

const environmentSchema = z.object({
	NAILBOX_PORT: portSchema,
	NAILBOX_BIND_HOST: bindHostSchema,
	NAILBOX_ALLOWED_HOSTS: allowedHostsSchema,
});

export class RuntimeSettingsError extends Error {
	constructor(message: string, options?: {cause?: unknown}) {
		super(message, options);
		this.name = 'RuntimeSettingsError';
	}
}

/**
 * Parses and validates the NAILBOX_* environment variables. Throws a
 * RuntimeSettingsError naming every invalid variable.
 */
export function parseRuntimeSettings(env: Readonly<Record<string, string | undefined>>): RuntimeSettings {
	const result = environmentSchema.safeParse(env);
	if (!result.success) {
		const problems = result.error.issues
			.map((issue) => `${issue.path.join('.') || 'environment'}: ${issue.message}`)
			.join('; ');
		throw new RuntimeSettingsError(`Invalid Nailbox environment settings: ${problems}`, {cause: result.error});
	}
	const {NAILBOX_PORT, NAILBOX_BIND_HOST, NAILBOX_ALLOWED_HOSTS} = result.data;
	return {
		port: NAILBOX_PORT,
		bindHost: NAILBOX_BIND_HOST,
		allowedHosts: new Set([...LOOPBACK_HOSTNAMES, ...(NAILBOX_ALLOWED_HOSTS ?? [])]),
	};
}
