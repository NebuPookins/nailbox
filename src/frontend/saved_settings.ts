/**
 * The settings, loaded from the server and saved on the device for when it
 * can't be reached.
 */
import {isUnreachable, type Result} from './api.js';
import {OfflineError} from './connection.js';
import type {SavedMail, SavedSettings} from './saved_mail.js';

type Name = keyof SavedSettings;
type Load<K extends Name> = () => Promise<Result<SavedSettings[K]>>;

export function createSavedSettings({savedMail, isOffline, isAccountConfirmed}: {
	savedMail: Pick<SavedMail, 'readSetting' | 'saveSetting'>;
	isOffline: () => boolean;
	/** Until it is, what the server sends may be another account's than what is saved. */
	isAccountConfirmed: () => boolean;
}) {
	/**
	 * A setting from the server, which is saved, or the saved one if the server
	 * can't be reached.
	 */
	async function load<K extends Name>(name: K, fetch: Load<K>): Promise<Result<SavedSettings[K]>> {
		const result = isOffline() ? null : await fetch();
		if (result?.ok) {
			if (isAccountConfirmed()) {
				savedMail.saveSetting(name, result.value);
			}
			return result;
		}
		if (result !== null && !isUnreachable(result.error)) {
			return result;
		}
		const kept = await savedMail.readSetting(name);
		if (kept !== null) {
			return {ok: true, value: kept};
		}
		console.warn('A setting is not saved on this device and the server cannot be reached', {name});
		return result ?? {ok: false, error: new OfflineError(`The ${name} setting isn't saved on this device.`)};
	}

	return {
		load,
		/** Brings the saved copy of a setting up to date after a change to it. */
		async saveChanged<K extends Name>(name: K, fetch: Load<K>): Promise<void> {
			const result = await load(name, fetch);
			if (!result.ok) {
				console.warn('Failed to save a changed setting on this device', {name}, result.error);
			}
		},
		/** For the thread viewer, which does with `fallback` while offline. */
		async forViewer<K extends Name>(name: K, fetch: Load<K>, fallback: SavedSettings[K]): Promise<SavedSettings[K]> {
			const result = await load(name, fetch);
			if (result.ok) {
				return result.value;
			}
			if (isOffline()) {
				return fallback;
			}
			throw result.error;
		},
		/** What is saved of each setting, to show before the server is asked. */
		async restore(): Promise<{readonly [K in Name]: SavedSettings[K] | null}> {
			const [labels, renderModes, trustedImageSenders] = await Promise.all([
				savedMail.readSetting('labels'),
				savedMail.readSetting('renderModes'),
				savedMail.readSetting('trustedImageSenders'),
			]);
			return {labels, renderModes, trustedImageSenders};
		},
	};
}
