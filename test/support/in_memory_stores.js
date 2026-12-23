/** The persisted stores, never written to disk. */
import { BundleData } from '../../models/bundle.js';
import { HideUntilData } from '../../models/hide_until.js';

export function inMemoryHideUntils(records = {}) {
	const hideUntils = new HideUntilData(records);
	hideUntils.save = async () => {};
	return hideUntils;
}

export function inMemoryBundles(bundlesById = {}) {
	const bundles = new BundleData(bundlesById);
	bundles.save = async () => {};
	return bundles;
}
