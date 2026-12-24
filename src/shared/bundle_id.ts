/** The ids of bundles, which the client generates so it can show a new bundle at once. */
import {randomHex} from './random_hex.js';

const BUNDLE_ID_BYTES = 8;

/** bundleIdFromBytes' output. */
const BUNDLE_ID_PATTERN = /^bnd_[0-9a-f]{16}$/;

export function isBundleId(value: unknown): value is string {
	return typeof value === 'string' && BUNDLE_ID_PATTERN.test(value);
}

/** A new random id. */
export function newBundleId(): string {
	return 'bnd_' + randomHex(BUNDLE_ID_BYTES);
}
