/**
 * The line above the list saying how old the mail shown is, whenever it may be
 * out of date: while offline, and while a saved copy waits to be replaced.
 */
import type {ConnectionState} from './connection.js';

/** An update that is quicker than this goes unmentioned. */
export const UPDATING_LINE_DELAY_MS = 2_000;

/** The time of day, with the date if that isn't today. */
function timeOf(sentAt: number, now: number): string {
	const sent = new Date(sentAt);
	const time = sent.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'});
	return sent.toDateString() === new Date(now).toDateString()
		? time
		: `${sent.toLocaleDateString([], {month: 'short', day: 'numeric'})}, ${time}`;
}

export function createMailAgeLine({now, setTimer, show}: {
	now: () => number;
	/** Returns what cancels the timer. */
	setTimer: (callback: () => void, delayMs: number) => () => void;
	/** null hides the line. */
	show: (text: string | null) => void;
}) {
	/** The mail shown: when it was asked for, and whether it is still up to date. */
	let mail: {readonly sentAt: number; readonly isFresh: boolean} | null = null;
	let isOffline = false;
	let isSlow = false;
	let cancelTimer = function(): void {};

	function render(): void {
		if (mail === null) {
			show(null);
		} else if (isOffline) {
			show(`Offline. Showing mail from ${timeOf(mail.sentAt, now())}.`);
		} else {
			show(!mail.isFresh && isSlow ? `Updating… showing mail from ${timeOf(mail.sentAt, now())}` : null);
		}
	}

	function stopWaiting(): void {
		cancelTimer();
		cancelTimer = function() {};
		isSlow = false;
	}

	function startWaiting(): void {
		stopWaiting();
		cancelTimer = setTimer(function() {
			isSlow = true;
			render();
		}, UPDATING_LINE_DELAY_MS);
	}

	return {
		/** Saved mail is now shown. */
		restored(sentAt: number): void {
			mail = {sentAt, isFresh: false};
			startWaiting();
			render();
		},
		/** Mail from the server is now shown. */
		received(sentAt: number): void {
			mail = {sentAt, isFresh: true};
			stopWaiting();
			render();
		},
		/** No mail is shown. */
		cleared(): void {
			mail = null;
			stopWaiting();
			render();
		},
		connectionChanged(state: ConnectionState): void {
			const wasOffline = isOffline;
			isOffline = state.kind === 'offline';
			if (isOffline) {
				mail = mail && {...mail, isFresh: false};
				stopWaiting();
			} else if (wasOffline && mail !== null && !mail.isFresh) {
				startWaiting();
			}
			render();
		},
		/** For the passing of midnight. */
		refresh: render,
	};
}
