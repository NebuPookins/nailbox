/** MailStorage in memory. `fail` makes chosen operations reject, as a full or broken device would. */
import { STORE_NAMES } from '../../src/frontend/storage.js';

export function memoryStorage() {
	const stores = new Map(STORE_NAMES.map((name) => [name, new Map()]));
	const storage = {
		stores,
		/** Operation names that reject. */
		fail: new Set(),
		/** While set, writes wait for it. */
		gate: null,
		async get(store, key) {
			check('get');
			return structuredClone(stores.get(store).get(key));
		},
		async entries(store) {
			check('entries');
			return structuredClone([...stores.get(store)]);
		},
		async write(writes) {
			await storage.gate;
			check('write');
			for (const write of writes) {
				if (write.kind === 'put') {
					stores.get(write.store).set(write.key, structuredClone(write.value));
				} else {
					stores.get(write.store).delete(write.key);
				}
			}
		},
		async update(store, key, change) {
			await storage.gate;
			check('update');
			const next = change(structuredClone(stores.get(store).get(key)));
			if (next !== undefined) {
				stores.get(store).set(key, structuredClone(next));
			}
		},
		async clear(names) {
			check('clear');
			names.forEach((name) => stores.get(name).clear());
		},
	};
	function check(operation) {
		if (storage.fail.has(operation)) {
			throw new Error(`${operation} failed`);
		}
	}
	return storage;
}
