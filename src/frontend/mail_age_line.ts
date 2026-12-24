/**
 * The line above the list saying how old the mail shown is, whenever it may be
 * out of date (while offline, and while a saved copy waits to be replaced), and
 * how many changes wait to be sent.
 */
import type {ConnectionState} from './connection.js';
import {changeCount} from './display_format.js';

/** An update that is quicker than this goes unmentioned. */
export const UPDATING_LINE_DELAY_MS = 2_000;
/** How long after connecting held up changes go unmentioned, as they are being sent. */
export const RECONNECT_GRACE_MS = 2_000;

export interface MailLine {
	readonly status: string | null;
	/** The label of the button that lists the waiting changes. */
	readonly waiting: string | null;
}

export interface ChangeCounts {
	readonly waiting: number;
	/** Those of them that aren't simply being sent. */
	readonly heldUp: number;
}

/** The time of day, with the date if that isn't today. */
export function timeOf(sentAt: number, now: number): string {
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
	show: (line: MailLine) => void;
}) {
	/** The mail shown: when it was asked for, and whether it is still up to date. */
	let mail: {readonly sentAt: number; readonly isFresh: boolean} | null = null;
	let isOffline = false;
	let isSlow = false;
	let cancelTimer = function(): void {};

	let changes: ChangeCounts = {waiting: 0, heldUp: 0};
	/** Offline, or connected only just now. */
	let isSettling = true;
	let cancelGrace = function(): void {};

	function waitingLabel(): string | null {
		if (changes.waiting === 0) {
			return null;
		}
		if (isOffline) {
			return `${changeCount(changes.waiting)} waiting.`;
		}
		return changes.heldUp > 0 && !isSettling ? `${changeCount(changes.waiting)} waiting to be sent.` : null;
	}

	function status(waiting: string | null): string | null {
		if (mail === null) {
			return isOffline && waiting !== null ? 'Offline.' : null;
		}
		if (isOffline) {
			return `Offline. Showing mail from ${timeOf(mail.sentAt, now())}.`;
		}
		if (mail.isFresh || !isSlow) {
			return null;
		}
		return `Updating… showing mail from ${timeOf(mail.sentAt, now())}${waiting === null ? '' : '.'}`;
	}

	function render(): void {
		const waiting = waitingLabel();
		show({status: status(waiting), waiting});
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
			cancelGrace();
			cancelGrace = function() {};
			isSettling = true;
			if (state.kind === 'online') {
				cancelGrace = setTimer(function() {
					isSettling = false;
					render();
				}, RECONNECT_GRACE_MS);
			}
			if (isOffline) {
				mail = mail && {...mail, isFresh: false};
				stopWaiting();
			} else if (wasOffline && mail !== null && !mail.isFresh) {
				startWaiting();
			}
			render();
		},
		changesChanged(counts: ChangeCounts): void {
			changes = counts;
			render();
		},
		/** For the passing of midnight. */
		refresh: render,
	};
}
