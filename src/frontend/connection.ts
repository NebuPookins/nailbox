/**
 * Whether Nailbox can be reached, as told by how requests to it end. The
 * browser's own online state isn't trusted: with Tailscale off, the phone is
 * "online" but Nailbox is out of reach.
 */
import type {Messenger} from './messenger_shim.js';

export type ConnectionState =
	| {readonly kind: 'connecting'}
	| {readonly kind: 'online'}
	| {readonly kind: 'offline'; readonly since: number};

export type Reachability = 'reachable' | 'unreachable';

/** A request that wasn't made, as there is no point while offline. */
export class OfflineError extends Error {
	override readonly name = 'OfflineError';
}

export const NOTHING_CHANGED_OFFLINE = "You're offline, so nothing was changed.";
export const REPLY_NOT_SENT_OFFLINE = "You're offline, so the reply wasn't sent.";
export const NOT_SAVED_OFFLINE = "This thread isn't saved on this device, so it can't be opened while offline.";

/** Says so and returns true if something can't be done for being offline. */
export type RefuseWhileOffline = (message?: string) => boolean;

export function createRefuseWhileOffline(
	connection: Pick<Connection, 'isOffline'>,
	messengerGetter: () => Pick<Messenger, 'error'>,
): RefuseWhileOffline {
	return (message = NOTHING_CHANGED_OFFLINE) => {
		if (!connection.isOffline()) {
			return false;
		}
		messengerGetter().error(message);
		return true;
	};
}

export interface Connection {
	state(): ConnectionState;
	isOffline(): boolean;
	report(outcome: Reachability): void;
	/** Asks the server whether it is there. Joins a probe already running; never rejects. */
	probe(): Promise<void>;
	subscribe(listener: (state: ConnectionState, previous: ConnectionState) => void): () => void;
}

export function createConnection({now, probe}: {
	now: () => number;
	/** Sends a request whose outcome ends up in report(). */
	probe: () => Promise<unknown>;
}): Connection {
	let state: ConnectionState = {kind: 'connecting'};
	let listeners: ReadonlyArray<(state: ConnectionState, previous: ConnectionState) => void> = [];
	let probing: Promise<void> | null = null;

	function become(next: ConnectionState): void {
		const previous = state;
		state = next;
		console.info('Connection to Nailbox changed', {from: previous.kind, to: next.kind});
		listeners.forEach((listener) => {
			try {
				listener(next, previous);
			} catch (error) {
				console.error('A connection listener failed', {from: previous.kind, to: next.kind}, error);
			}
		});
	}

	function runProbe(): Promise<void> {
		probing ??= new Promise<unknown>((resolve) => { resolve(probe()); })
			.then(() => {})
			.catch((error: unknown) => { console.error('Probing for Nailbox failed', error); })
			.finally(() => { probing = null; });
		return probing;
	}

	return {
		state: () => state,
		isOffline: () => state.kind === 'offline',
		report(outcome) {
			if (outcome === 'reachable') {
				if (state.kind !== 'online') {
					become({kind: 'online'});
				}
			} else if (state.kind !== 'offline') {
				become({kind: 'offline', since: now()});
				// Once only, so that a failing probe can't set off the next.
				void runProbe();
			}
		},
		probe: runProbe,
		subscribe(listener) {
			listeners = [...listeners, listener];
			return () => { listeners = listeners.filter((other) => other !== listener); };
		},
	};
}

export const MIN_RECONNECT_INTERVAL_MS = 15_000;

/**
 * Calls run whenever Nailbox can be reached again after being offline, but not
 * often: were one request to keep failing while others got through, each
 * recovery would lead straight to the next outage.
 */
export function whenBackOnline(connection: Pick<Connection, 'subscribe'>, {now, setTimer, run}: {
	now: () => number;
	setTimer: (callback: () => void, delayMs: number) => unknown;
	run: () => void;
}): void {
	let lastRunAt = -Infinity;
	let isScheduled = false;
	connection.subscribe((state, previous) => {
		if (previous.kind !== 'offline' || state.kind !== 'online' || isScheduled) {
			return;
		}
		isScheduled = true;
		// Never at once, as this is called from within the request that got through.
		// Nor later than the interval, even after the clock is set back.
		setTimer(() => {
			isScheduled = false;
			lastRunAt = now();
			run();
		}, Math.min(MIN_RECONNECT_INTERVAL_MS, Math.max(0, lastRunAt + MIN_RECONNECT_INTERVAL_MS - now())));
	});
}
