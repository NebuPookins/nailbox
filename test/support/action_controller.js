/** The thread action controller over a real queue that saves nothing and whose account is confirmed. */
import { createActionQueue } from '../../src/frontend/action_queue.js';
import { createThreadActionController as createController } from '../../src/frontend/thread_action_controller.js';
import { createSavedMail } from '../../src/frontend/saved_mail.js';

export function createThreadActionController({ appApi, messengerGetter, threadList, refreshThreadList = () => {}, forgetThreadData = () => {}, isOffline = () => false }) {
	const queue = createActionQueue({
		apiFor: () => appApi,
		threadList,
		storage: createSavedMail({ storage: null, setTimer: () => () => {}, persist: async () => false }).queue,
		account: () => ({ address: 'me@example.com', status: 'confirmed' }),
		isOffline,
		now: () => Date.now(),
		setTimer: () => () => {},
		withLock: (work) => work(),
		notifyOtherTabs() {},
	});
	return createController({ queue, messengerGetter, threadList, refreshThreadList, forgetThreadData });
}
