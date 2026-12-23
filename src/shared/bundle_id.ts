/** The ids of bundles, which the client generates so it can show a new bundle at once. */

const BUNDLE_ID_BYTES = 8;

/** bundleIdFromBytes' output. */
const BUNDLE_ID_PATTERN = /^bnd_[0-9a-f]{16}$/;

export function isBundleId(value: unknown): value is string {
	return typeof value === 'string' && BUNDLE_ID_PATTERN.test(value);
}

/** A new random id. */
export function newBundleId(): string {
	const bytes = globalThis.crypto.getRandomValues(new Uint8Array(BUNDLE_ID_BYTES));
	return 'bnd_' + Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
