/**
 * Keeps one mailbox request from leaving the list stale: it is given up on when
 * nothing arrives, and replaced if it was sent before an outage.
 */
import type {Mailbox} from '../shared/mailbox.js';
import type {Result} from './api.js';
import type {MsgHandle} from './messenger_shim.js';

/** Not a limit on the whole request, as a big mailbox may take long on a slow link. */
export const MAILBOX_NO_DATA_TIMEOUT_MS = 30_000;

export type MailboxAnswer =
	| {readonly kind: 'answered'; readonly result: Result<Mailbox>}
	| {readonly kind: 'stalled'}
	/** Aborted through the caller's signal. */
	| {readonly kind: 'abandoned'};

/** Aborting a request makes it end without reporting the connection as lost. */
export function fetchMailboxUnlessStalled(
	fetchMailbox: (options: {readonly signal: AbortSignal; readonly onProgress: () => void}) => Promise<Result<Mailbox>>,
	{signal, setTimer}: {
		signal: AbortSignal;
		/** Returns what cancels the timer. */
		setTimer: (callback: () => void, delayMs: number) => () => void;
	},
): Promise<MailboxAnswer> {
	if (signal.aborted) {
		return Promise.resolve({kind: 'abandoned'});
	}
	const request = new AbortController();
	return new Promise<MailboxAnswer>((resolve, reject) => {
		let isOver = false;
		let cancelTimer = (): void => {};
		function end(): void {
			isOver = true;
			cancelTimer();
			signal.removeEventListener('abort', abandon);
		}
		function giveUp(answer: Exclude<MailboxAnswer, {kind: 'answered'}>): void {
			console.warn('Aborting a mailbox request', {why: answer.kind});
			end();
			resolve(answer);
			request.abort();
		}
		function abandon(): void {
			giveUp({kind: 'abandoned'});
		}
		function onProgress(): void {
			if (!isOver) {
				cancelTimer();
				cancelTimer = setTimer(() => giveUp({kind: 'stalled'}), MAILBOX_NO_DATA_TIMEOUT_MS);
			}
		}
		signal.addEventListener('abort', abandon);
		onProgress();
		fetchMailbox({signal: request.signal, onProgress}).then(
			(result) => {
				if (!isOver) {
					end();
					resolve({kind: 'answered', result});
				}
			},
			(error: unknown) => {
				if (!isOver) {
					end();
					reject(error);
				}
			},
		);
	});
}

export interface CoalescedRefresh {
	/**
	 * Loads, or if a load is running, has it followed by another. One from before
	 * an outage is aborted and replaced instead.
	 */
	refresh(handle: MsgHandle): Promise<void>;
	/** Call when the connection is lost. */
	outage(): void;
	/** Aborts the running load, e.g. as its mail is no longer to be shown. */
	abandon(): void;
	isRunning(): boolean;
}

export function createCoalescedRefresh({load, silentHandle}: {
	load: (handle: MsgHandle, signal: AbortSignal) => Promise<void>;
	/** For the loads that follow another. */
	silentHandle: () => MsgHandle;
}): CoalescedRefresh {
	interface Running {
		readonly abort: AbortController;
		readonly isOutdated: boolean;
		readonly isPending: boolean;
	}
	let running: Running | null = null;

	function abandon(): void {
		const abandoned = running;
		running = null;
		abandoned?.abort.abort();
	}

	async function refresh(handle: MsgHandle): Promise<void> {
		if (running !== null && !running.isOutdated) {
			running = {...running, isPending: true};
			handle.update({type: 'success', message: 'A refresh is already running; the thread list will update again when it finishes.'});
			return;
		}
		abandon();
		const abort = new AbortController();
		running = {abort, isOutdated: false, isPending: false};
		try {
			await load(handle, abort.signal);
		} finally {
			// Not if replaced or abandoned meanwhile.
			if (running?.abort === abort) {
				const {isPending} = running;
				running = null;
				if (isPending) {
					await refresh(silentHandle());
				}
			}
		}
	}

	return {
		refresh,
		outage() {
			if (running !== null) {
				running = {...running, isOutdated: true};
			}
		},
		abandon,
		isRunning: () => running !== null,
	};
}
