/**
 * Saves the user's triage actions on the device and sends them when Nailbox can
 * be reached, in order, also after the app was closed. Each shows in the list
 * from the moment it is taken until a mailbox that reflects it is saved. What to
 * send and what an Undo takes with it is decided in action_queue_state.
 *
 * The server lets every request be sent twice or hours late, so an action whose
 * answer was lost is simply sent again.
 */
import {randomHex} from '../shared/random_hex.js';
import type {AppApi} from './api.js';
import {
	bundleRemovalThreadIds,
	effectsOf,
	filledFrom,
	isNeedless,
	keptThreadCount,
	onlyThreads,
	requestOf,
	reverseOf,
	type Operation,
	type Outcome,
} from './action_operations.js';
import {
	actionOf,
	changedEntry,
	compareActions,
	entryOf,
	failureOf,
	isHolding,
	isUnsent,
	latestActionOn,
	markUndone,
	MAX_SERVER_FAILURES,
	misorderedReverses,
	queuedActionSchema,
	rankOf,
	renumbered,
	retireActions,
	RETRY_MAX_DELAY_MS,
	retryDelayMs,
	sendable,
	sentOutcomeOf,
	stalled,
	undoPlan,
	withEntry,
	withoutEntry,
	type Entry,
	type LatestAction,
	type Progress,
	type QueuedAction,
	type QueueState,
	type SendContext,
	type Sender,
	type WaitReason,
} from './action_queue_state.js';
import type {SavedQueue} from './saved_mail.js';
import type {SettleActions, ThreadListStore} from './thread_list_store.js';

/** How long sending waits for the device's storage, which can hang. */
export const STORAGE_WAIT_MS = 1_000;
/** How long after each failure to remove a record from the device it is tried again. */
const REMOVAL_RETRY_DELAYS_MS: readonly number[] = [500, 2_000, 5_000];
export const NOT_SAVED_MESSAGE = "You're offline and it couldn't be saved on this device, so nothing was changed.";
/** The same for an action that a request was already made for. */
export const NOT_SAVED_UNANSWERED_MESSAGE = "Nailbox didn't answer and the change couldn't be saved on this device, so it may not have been made.";

/** How an action first turned out, for its announcement. */
export type FirstOutcome =
	| {readonly kind: 'sent'; readonly outcome: Outcome}
	/** Saved, to be sent later. */
	| {readonly kind: 'waiting'; readonly why: WaitReason}
	/** It is off the list again. error is null if it couldn't be saved. */
	| {readonly kind: 'failed'; readonly message: string; readonly error: Error | null}
	/** Undone or discarded before it was sent. */
	| {readonly kind: 'cancelled'}
	/** Another tab dealt with it. */
	| {readonly kind: 'elsewhere'};

export interface Queued {
	readonly id: string;
	readonly operation: Operation;
	readonly first: Promise<FirstOutcome>;
}

export interface NewAction {
	readonly operation: Operation;
	readonly description: string;
}

export type UndoResult =
	| {readonly kind: 'unavailable'}
	| {
		readonly kind: 'undone';
		/** The other actions that were dropped with it. */
		readonly alsoUndone: ReadonlyArray<{readonly id: string; readonly description: string}>;
		/** The reverses that were queued; empty if nothing has to be sent. */
		readonly reverses: readonly Queued[];
	};

/** An action that is still to be sent. */
export interface WaitingChange {
	readonly id: string;
	readonly operation: Operation;
	readonly description: string;
	readonly madeAt: number;
	/** A reverse of it is already queued. */
	readonly undone: boolean;
	/** Why it isn't on its way; null if it is, or will be in turn. */
	readonly waitingFor: WaitReason | null;
	readonly serverFailures: number;
	/** The ids of the other actions that undoing it would drop; null if it can't be undone. */
	readonly alsoUndoes: readonly string[] | null;
	readonly lastError: string | null;
}

/** What became of an action that no longer waits. */
export type Fate =
	/** keptThreads: how many of a bundle's threads stayed in the inbox for good. */
	| {readonly kind: 'sent'; readonly keptThreads: number}
	| {readonly kind: 'failed'; readonly message: string}
	| {readonly kind: 'elsewhere'}
	/** Undone or discarded. */
	| {readonly kind: 'gone'};

/** An action that is over but whose record couldn't be removed, so a later launch may send it. */
export interface Leftover {
	readonly description: string;
	readonly reason: 'undone' | 'failed';
}

/** An action that failed, or partly so, with no announcement of its own to say it. */
export interface SendFailure {
	readonly description: string;
	readonly message: string;
}

export type QueueEvent =
	| {readonly kind: 'sent'; readonly operation: Operation}
	/**
	 * How many actions the user had been told would be sent later now were, and
	 * what failed while sending them.
	 */
	| {readonly kind: 'summary'; readonly sent: number; readonly failures: readonly SendFailure[]}
	| ({readonly kind: 'failed'} & SendFailure)
	| {readonly kind: 'sign-in-needed'}
	/** The server holds another account's mail than an action is meant for. */
	| {readonly kind: 'account-check-needed'}
	/** Actions that can't be sent, as another account is connected. */
	| {readonly kind: 'dropped'; readonly count: number}
	| ({readonly kind: 'not-removed'} & Leftover)
	/** Another tab sent something, so the list may be out of date. */
	| {readonly kind: 'elsewhere'};

export interface ActionQueue {
	/** Reads what was saved earlier and shows it in the list. */
	load(): Promise<void>;
	/** Shows the actions at once, saves them, and sends them when it can. */
	add(actions: readonly NewAction[]): Queued[];
	undo(id: string): UndoResult;
	canUndo(id: string): boolean;
	/** See latestActionOn. */
	latestOn(key: string): LatestAction | null;
	/** For an id that waiting() no longer lists. */
	fateOf(id: string): Fate;
	/** In the order made. */
	waiting(): WaitingChange[];
	waitingCount(): number;
	/** How many of those are held up: not on their way, or the user was told they wait. */
	heldUpCount(): number;
	/** Told whenever waiting() may have changed. */
	subscribe(listener: () => void): () => void;
	onEvent(listener: (event: QueueEvent) => void): () => void;
	/** Call when Nailbox can be reached again. */
	resume(): void;
	connectionChanged(): void;
	/** Call when what is known of the account changes. */
	accountChanged(): void;
	/** A mailbox asked for at this time is on screen. */
	mailboxReceived(askedAt: number): void;
	/** A mailbox asked for at this time is saved on the device. */
	mailboxSaved(askedAt: number): void;
	/** Takes in what other tabs have saved. */
	sync(): Promise<void>;
	/** Forgets everything in memory, as it is being erased. Returns how many were still to be sent. */
	discard(): number;
	/** Shows the actions in the list again, after the list was emptied. */
	reapply(): void;
}

const ID_BYTES = 8;

/** A record that is still to be removed from the device. */
interface Removal {
	/** Resolves to true once nothing is left that could be sent. */
	readonly run: () => Promise<boolean>;
	/** Told once if the retries run out; null if what is left can do no harm. */
	readonly leftover: Leftover | null;
	readonly retries: number;
	readonly isRunning: boolean;
	readonly cancelTimer: (() => void) | null;
}

function asError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}

export function createActionQueue({apiFor, threadList, storage, account, isOffline, now, setTimer, withLock, notifyOtherTabs}: {
	/** Sends requests that are meant for this account. */
	apiFor: (account: string | null) => AppApi;
	threadList: Pick<ThreadListStore, 'begin' | 'batch'>;
	storage: SavedQueue;
	account: () => Sender;
	isOffline: () => boolean;
	now: () => number;
	/** Returns what cancels the timer. */
	setTimer: (callback: () => void, delayMs: number) => () => void;
	/** Runs work while no other tab is sending. */
	withLock: (work: () => Promise<void>) => Promise<void>;
	notifyOtherTabs: () => void;
}): ActionQueue {
	// Only ever reassigned to the result of an action_queue_state transition.
	let state: QueueState = {entries: [], retired: new Map()};
	/** How to end each entry's changes to the list, and who awaits its outcome. */
	const listHandles = new Map<string, SettleActions>();
	const awaiting = new Map<string, (outcome: FirstOutcome) => void>();
	/** Ids not to take in again from a read that was under way when they were removed. */
	const removed = new Set<string>();
	const removals = new Map<string, Removal>();
	/** Ids whose record never got onto the device. */
	const unstored = new Set<string>();
	/** Why each dropped action failed. */
	const failures = new Map<string, string>();
	let changeListeners: ReadonlyArray<() => void> = [];
	let eventListeners: ReadonlyArray<(event: QueueEvent) => void> = [];
	/** Counts the discards; answers from before one are ignored. */
	let generation = 0;
	let nextSeq = 0;
	let hasReadStorage = false;
	/** Ids of the actions made before the saved queue was read, to be numbered after it. */
	const unnumbered = new Set<string>();
	let loading: Promise<void> | null = null;
	let savedThrough = 0;
	/** After the server refused an action for the account's sake, nothing is sent until then. */
	let paused: {readonly until: number; readonly status: 'expired' | 'unconfirmed'} | null = null;
	let pumping = false;
	let wake = (): void => {};
	let cancelRetryTimer = (): void => {};
	let sentSinceSummary = 0;
	/** The failures of the current drain, for its summary. */
	let drainFailures: readonly SendFailure[] = [];

	function context(): SendContext {
		const known = account();
		return {
			account: known.status === 'confirmed' && paused !== null && isHolding(paused.until, now()) ? {...known, status: paused.status} : known,
			isOffline: isOffline(),
			now: now(),
		};
	}

	function emit(event: QueueEvent): void {
		eventListeners.forEach((listener) => {
			try {
				listener(event);
			} catch (error) {
				console.error('Action queue: a listener failed', {event: event.kind}, error);
			}
		});
	}

	function changed(): void {
		changeListeners.forEach((listener) => {
			try {
				listener();
			} catch (error) {
				console.error('Action queue: a change listener failed', error);
			}
		});
	}

	function reportFailure(failure: SendFailure): void {
		drainFailures = [...drainFailures, failure];
		emit({kind: 'failed', ...failure});
	}

	/** false if nobody awaits it. */
	function resolveFirst(id: string, outcome: FirstOutcome): boolean {
		const resolve = awaiting.get(id);
		awaiting.delete(id);
		resolve?.(outcome);
		return resolve !== undefined;
	}

	function settleList(id: string, outcome: boolean | 'waiting'): void {
		listHandles.get(id)?.(() => outcome);
		if (outcome === false) {
			listHandles.delete(id);
		}
	}

	function showInList(entry: Entry): void {
		const {id, operation, madeAt} = entry.action;
		listHandles.set(id, threadList.begin(effectsOf(operation, madeAt, sentOutcomeOf(entry.action)), entry.listWaiting ? 'waiting' : 'in-flight'));
		if (entry.action.progress.kind === 'sent') {
			settleList(id, true);
		}
	}

	/**
	 * Writes a change to a record that is on the device, unless another tab has
	 * taken it further or deleted it. revert allows going back to never attempted.
	 */
	function persist(action: QueuedAction, {revert = false} = {}): Promise<boolean> {
		return storage.update(action.id, (existing) => {
			const stored = queuedActionSchema.safeParse(existing);
			return stored.success && (revert || rankOf(stored.data.progress) <= rankOf(action.progress)) ? action : undefined;
		}).then((isSaved) => {
			if (isSaved) {
				notifyOtherTabs();
				retryRemovals();
			}
			return isSaved;
		});
	}

	function retryRemovals(): void {
		[...removals.keys()].forEach(attemptRemoval);
	}

	function retryLater(id: string, removal: Removal): Removal {
		if (removal.cancelTimer !== null) {
			return removal;
		}
		if (removal.retries < REMOVAL_RETRY_DELAYS_MS.length) {
			const cancelTimer = setTimer(() => {
				const current = removals.get(id);
				if (current !== undefined) {
					removals.set(id, {...current, cancelTimer: null});
					attemptRemoval(id);
				}
			}, REMOVAL_RETRY_DELAYS_MS[removal.retries]);
			return {...removal, retries: removal.retries + 1, cancelTimer};
		}
		if (removal.leftover !== null && !unstored.has(id)) {
			console.error('Action queue: giving up on removing a record for now', {id, ...removal.leftover});
			emit({kind: 'not-removed', ...removal.leftover});
		}
		return {...removal, leftover: null};
	}

	function attemptRemoval(id: string): void {
		const removal = removals.get(id);
		if (removal === undefined || removal.isRunning) {
			return;
		}
		removals.set(id, {...removal, isRunning: true});
		const startedIn = generation;
		removal.run().then((isGone) => {
			const current = removals.get(id);
			if (startedIn !== generation || current === undefined) {
				return;
			}
			if (isGone) {
				current.cancelTimer?.();
				removals.delete(id);
				notifyOtherTabs();
				retryRemovals();
			} else {
				console.warn('Action queue: failed to remove a record from the device', {id, retries: current.retries});
				removals.set(id, retryLater(id, {...current, isRunning: false}));
			}
		}).catch((error: unknown) => {
			console.error('Action queue: removing a record failed unexpectedly', {id}, error);
			const current = removals.get(id);
			if (startedIn === generation && current !== undefined) {
				removals.set(id, retryLater(id, {...current, isRunning: false}));
			}
		});
	}

	/** Also keeps the id from being taken in again, however long the removal takes. */
	function removeFromDevice(id: string, run: () => Promise<boolean>, leftover: Leftover | null): void {
		removed.add(id);
		if (!storage.hasStorage) {
			return;
		}
		removals.get(id)?.cancelTimer?.();
		removals.set(id, {run, leftover, retries: 0, isRunning: false, cancelTimer: null});
		attemptRemoval(id);
	}

	function deleteStored(id: string, leftover: Leftover | null = null): void {
		removeFromDevice(id, () => storage.remove([id]), leftover);
	}

	/** Drops a queued reverse that turns out to have nothing to do. */
	function withdraw(id: string): void {
		state = withoutEntry(state, id);
		settleList(id, false);
		deleteStored(id);
		resolveFirst(id, {kind: 'cancelled'});
	}

	/** Takes a failed action off the list and out of the queue. */
	function drop(id: string, message: string, error: Error | null): void {
		const entry = entryOf(state, id);
		if (entry === undefined) {
			return;
		}
		state = withoutEntry(state, id);
		failures.set(id, message);
		settleList(id, false);
		deleteStored(id, error === null ? null : {description: entry.action.description, reason: 'failed'});
		if (!resolveFirst(id, {kind: 'failed', message, error})) {
			reportFailure({description: entry.action.description, message});
		}
	}

	/** A send in the future means the clock was set back; unchanged, no mailbox would be newer for a long while. */
	function forgetFutureSends(): void {
		for (const {action} of state.entries) {
			if (action.progress.kind === 'sent' && action.progress.sentAt > now()) {
				patchAction(action.id, {progress: {...action.progress, sentAt: now()}});
			}
		}
	}

	/** Retires the sent actions whose effect is in a mailbox asked for at askedAt. */
	function retireSentBefore(askedAt: number, includes: (entry: Entry) => boolean): void {
		forgetFutureSends();
		const covered = state.entries
			.filter((entry) => entry.action.progress.kind === 'sent' && entry.action.progress.sentAt < askedAt && includes(entry))
			.map((entry) => entry.action);
		state = retireActions(state, covered);
		threadList.batch(() => {
			for (const {id} of covered) {
				settleList(id, false);
				deleteStored(id);
			}
		});
	}

	/** Changes a queued action and saves the change. */
	function patchAction(id: string, patch: Partial<QueuedAction>): void {
		const entry = entryOf(state, id);
		if (entry !== undefined) {
			const action = {...entry.action, ...patch};
			state = changedEntry(state, id, (one) => ({...one, action}));
			void persist(action);
		}
	}

	/** Tells the list and the announcements of the actions that are held up. */
	function settleWaiting(): void {
		const before = state;
		const reasons = stalled(state, context());
		threadList.batch(() => {
			for (const [id, why] of reasons) {
				const entry = entryOf(state, id);
				if (entry === undefined) {
					continue;
				}
				if (entry.saved === 'unsaved' && why === 'offline') {
					console.error('Action queue: dropping an action that would be lost, as it is not saved', {id, description: entry.action.description});
					drop(id, entry.action.progress.kind === 'waiting' ? NOT_SAVED_MESSAGE : NOT_SAVED_UNANSWERED_MESSAGE, null);
					continue;
				}
				if (!entry.listWaiting) {
					state = changedEntry(state, id, (one) => ({...one, listWaiting: true}));
					settleList(id, 'waiting');
				}
				// While it is being saved, it isn't yet known whether it will be kept.
				if (entry.saved !== 'saving' && resolveFirst(id, {kind: 'waiting', why}) && !entry.action.deferred) {
					patchAction(id, {deferred: true});
				}
			}
		});
		if (state !== before) {
			changed();
		}
	}

	function scheduleRetry(): void {
		cancelRetryTimer();
		cancelRetryTimer = () => {};
		const due = state.entries.flatMap((entry) => (isUnsent(entry.action) && !entry.sending && entry.hold !== null && isHolding(entry.hold.until, now()) ? [entry.hold.until] : []));
		if (due.length > 0) {
			cancelRetryTimer = setTimer(() => {
				settleWaiting();
				pump();
			}, Math.min(...due) - now());
		}
	}

	/** Settles for the storage being done or taking too long. */
	function briefly(work: Promise<unknown>): Promise<void> {
		return new Promise((resolve) => {
			const cancel = setTimer(() => {
				console.warn('Action queue: not waiting any longer for the storage');
				resolve();
			}, STORAGE_WAIT_MS);
			work.catch((error: unknown) => { console.error('Action queue: a storage step failed', error); }).finally(() => {
				cancel();
				resolve();
			});
		});
	}

	/**
	 * Marks the record as attempted before it is sent. 'gone' and a record mean
	 * another tab got there first; 'claimed-again' that a request was made before.
	 */
	async function claim(entry: Entry): Promise<'claimed' | 'claimed-again' | 'gone' | QueuedAction> {
		let found: 'claimed' | 'claimed-again' | 'gone' | QueuedAction = 'claimed';
		if (entry.saved !== 'unsaved') {
			await briefly(storage.update(entry.action.id, (existing) => {
				const stored = queuedActionSchema.safeParse(existing);
				if (!stored.success) {
					found = existing === undefined && entry.saved === 'saved' ? 'gone' : 'claimed';
					return undefined;
				}
				if (!isUnsent(stored.data)) {
					found = stored.data;
					return undefined;
				}
				found = stored.data.progress.kind === 'attempted' ? 'claimed-again' : 'claimed';
				return {...stored.data, progress: {kind: 'attempted'} satisfies Progress};
			}));
		}
		return found;
	}

	async function send(id: string): Promise<void> {
		const entry = entryOf(state, id);
		if (entry === undefined) {
			return;
		}
		const sentIn = generation;
		const before = entry.action.progress;
		state = changedEntry(state, id, (one) => ({...one, sending: true, hold: null}));
		const claimed = await claim(entry);
		const current = entryOf(state, id);
		if (sentIn !== generation || current === undefined) {
			return;
		}
		if (claimed !== 'claimed' && claimed !== 'claimed-again') {
			takenElsewhere(id, claimed === 'gone' ? null : claimed);
			return;
		}
		const {account: sender, isOffline: offline} = context();
		if (offline || sender.status !== 'confirmed' || sender.address !== current.action.account) {
			state = changedEntry(state, id, (one) => ({...one, sending: false}));
			void persist(current.action, {revert: true});
			return;
		}
		state = changedEntry(state, id, (one) => ({...one, action: {...one.action, progress: {kind: 'attempted'}}}));
		changed();
		// What it undoes may have been sent by another tab, which couldn't fill this in.
		const source = current.action.reverses === null ? undefined : actionOf(state, current.action.reverses);
		const sourceOutcome = source === undefined ? null : sentOutcomeOf(source);
		if (sourceOutcome !== null && isNeedless(current.action.operation, sourceOutcome)) {
			withdraw(id);
			changed();
			return;
		}
		const operation = sourceOutcome === null ? current.action.operation : filledFrom(current.action.operation, sourceOutcome);
		state = changedEntry(state, id, (one) => ({...one, action: {...one.action, operation}}));
		console.info('Action queue: sending', {id, description: current.action.description});
		let result: Awaited<ReturnType<ReturnType<typeof requestOf>>>;
		try {
			result = await requestOf(operation, apiFor(current.action.account))();
		} catch (error) {
			console.error('Action queue: a request threw', {id, operation}, error);
			result = {ok: false, error: asError(error)};
		}
		if (sentIn !== generation || entryOf(state, id) === undefined) {
			console.info('Action queue: ignoring the answer to a discarded action', {id});
			return;
		}
		if (result.ok) {
			// Not for a retry, or after a lost answer: an earlier request of this action may be what took them out.
			const isFirstRequest = claimed === 'claimed' && before.kind === 'waiting' && current.action.retryOf === null;
			succeeded(id, result.value.kind === 'removed' && !isFirstRequest ? {...result.value, alreadyOutThreadIds: []} : result.value);
		} else {
			failed(id, result.error, before);
		}
		changed();
	}

	/** Sends a bundle removal again for the threads it may yet work for, which stay off the list. */
	function retryFailed(entry: Entry, retryable: readonly string[]): void {
		const action: QueuedAction = {
			...entry.action,
			id: randomHex(ID_BYTES),
			operation: onlyThreads(entry.action.operation, retryable),
			progress: {kind: 'waiting'},
			serverFailures: 0,
			undone: false,
			retryOf: entry.action.retryOf ?? entry.action.id,
		};
		const attempts = entry.attempts + 1;
		if (unnumbered.has(entry.action.id)) {
			unnumbered.add(action.id);
		}
		state = withEntry(state, {
			action,
			saved: storage.hasStorage ? 'saving' : 'unsaved',
			sending: false,
			attempts,
			hold: {until: now() + retryDelayMs(attempts), why: 'later'},
			listWaiting: entry.listWaiting,
		});
		const all = bundleRemovalThreadIds(entry.action.operation);
		const again = bundleRemovalThreadIds(action.operation);
		const settle = listHandles.get(entry.action.id);
		if (settle !== undefined) {
			listHandles.set(action.id, (succeeded) => settle((index) => {
				const position = again.indexOf(all[index]);
				return position < 0 ? undefined : succeeded(position);
			}));
		}
		save(action);
	}

	function succeeded(id: string, outcome: Outcome): void {
		const entry = entryOf(state, id);
		if (entry === undefined) {
			return;
		}
		const action: QueuedAction = {...entry.action, progress: {kind: 'sent', sentAt: now(), outcome}, lastError: null};
		state = changedEntry(state, id, (one) => ({...one, action, sending: false, hold: null}));
		const retryable = outcome.kind === 'removed' ? outcome.retryableThreadIds : [];
		threadList.batch(() => {
			if (retryable.length > 0) {
				retryFailed(entry, retryable);
			}
			const threadIds = bundleRemovalThreadIds(action.operation);
			listHandles.get(id)?.((index) => {
				if (outcome.kind !== 'removed') {
					return true;
				}
				return retryable.includes(threadIds[index]) ? undefined : outcome.threadIds.includes(threadIds[index]);
			});
		});
		for (const other of state.entries.filter((one) => one.action.reverses === id && isUnsent(one.action))) {
			if (isNeedless(other.action.operation, outcome)) {
				withdraw(other.action.id);
			} else {
				patchAction(other.action.id, {operation: filledFrom(other.action.operation, outcome)});
			}
		}
		void persist(action);
		if (!resolveFirst(id, {kind: 'sent', outcome}) && action.deferred) {
			sentSinceSummary += 1;
			const shortfall = keptThreadCount(outcome);
			if (shortfall > 0) {
				reportFailure({description: action.description, message: `${shortfall} of its threads stayed in the inbox.`});
			}
		}
		emit({kind: 'sent', operation: action.operation});
	}

	function failed(id: string, error: Error, before: Progress): void {
		const entry = entryOf(state, id);
		if (entry === undefined) {
			return;
		}
		const failure = failureOf(error);
		const serverFailures = entry.action.serverFailures + (failure === 'server-error' ? 1 : 0);
		console.error('Action queue: failed to send', {id, failure, serverFailures, description: entry.action.description, operation: entry.action.operation}, error);
		if (failure === 'final' || serverFailures >= MAX_SERVER_FAILURES) {
			drop(id, error.message, error);
			return;
		}
		const wasNotCarriedOut = failure === 'refused' || failure === 'account-mismatch';
		const action: QueuedAction = {
			...entry.action,
			progress: wasNotCarriedOut ? before : {kind: 'attempted'},
			serverFailures,
			// Not reaching Nailbox says nothing about the action.
			lastError: failure === 'unreachable' || wasNotCarriedOut ? entry.action.lastError : error.message,
		};
		const attempts = entry.attempts + 1;
		const why: WaitReason = failure === 'sign-in' ? 'sign-in' : failure === 'later' || failure === 'server-error' || failure === 'account-mismatch' ? 'later' : 'offline';
		const delayMs = failure === 'sign-in' ? RETRY_MAX_DELAY_MS : retryDelayMs(attempts);
		state = changedEntry(state, id, (one) => ({...one, action, sending: false, attempts, hold: {until: now() + delayMs, why}}));
		void persist(action, {revert: wasNotCarriedOut});
		if (failure === 'sign-in') {
			paused = {until: now() + delayMs, status: 'expired'};
			emit({kind: 'sign-in-needed'});
		} else if (failure === 'account-mismatch') {
			paused = {until: now() + delayMs, status: 'unconfirmed'};
			emit({kind: 'account-check-needed'});
		}
	}

	function takenElsewhere(id: string, stored: QueuedAction | null): void {
		const entry = entryOf(state, id);
		if (entry === undefined) {
			return;
		}
		if (stored !== null && stored.progress.kind === 'sent') {
			state = changedEntry(state, id, (one) => ({...one, action: stored, saved: 'saved', sending: false, hold: null}));
			settleList(id, true);
			resolveFirst(id, {kind: 'sent', outcome: stored.progress.outcome});
		} else {
			state = retireActions(state, [entry.action]);
			// Kept until the next mailbox, which shows what became of it.
			settleList(id, stored?.progress.kind !== 'cancelled');
			listHandles.delete(id);
			resolveFirst(id, {kind: stored?.progress.kind === 'cancelled' ? 'cancelled' : 'elsewhere'});
		}
		emit({kind: 'elsewhere'});
	}

	async function drain(): Promise<void> {
		const startedIn = generation;
		await briefly(readStorage());
		const running = new Set<Promise<void>>();
		drainFailures = [];
		while (startedIn === generation) {
			for (const entry of sendable(state, context())) {
				const sending: Promise<void> = send(entry.action.id)
					.catch((error: unknown) => {
						console.error('Action queue: sending failed unexpectedly', {id: entry.action.id}, error);
						const current = entryOf(state, entry.action.id);
						if (current !== undefined && !isUnsent(current.action)) {
							resolveFirst(entry.action.id, {kind: 'failed', message: 'Sent, but showing the result failed.', error: asError(error)});
						}
						state = changedEntry(state, entry.action.id, (one) => ({...one, sending: false, hold: {until: now() + RETRY_MAX_DELAY_MS, why: 'later'}}));
					})
					.finally(() => { running.delete(sending); });
				running.add(sending);
			}
			settleWaiting();
			if (running.size === 0) {
				break;
			}
			await Promise.race([...running, new Promise<void>((resolve) => { wake = resolve; })]);
		}
		const sent = sentSinceSummary;
		const failures = drainFailures;
		sentSinceSummary = 0;
		drainFailures = [];
		if (sent > 0) {
			emit({kind: 'summary', sent, failures});
		}
	}

	function pump(): void {
		if (pumping) {
			wake();
			return;
		}
		if (sendable(state, context()).length === 0) {
			scheduleRetry();
			return;
		}
		pumping = true;
		withLock(drain).then(() => {
			pumping = false;
			settleWaiting();
			scheduleRetry();
			// Something may have been added as it finished.
			if (sendable(state, context()).length > 0) {
				pump();
			}
		}).catch((error: unknown) => {
			pumping = false;
			console.error('Action queue: failed to send what is waiting', error);
			scheduleRetry();
		});
	}

	function save(action: QueuedAction): void {
		if (!storage.hasStorage) {
			return;
		}
		const savedIn = generation;
		void storage.put(action.id, action).then((isSaved) => {
			if (savedIn !== generation) {
				return;
			}
			state = changedEntry(state, action.id, (one) => ({...one, saved: isSaved ? 'saved' : 'unsaved'}));
			if (isSaved) {
				notifyOtherTabs();
				retryRemovals();
			} else {
				unstored.add(action.id);
			}
			settleWaiting();
			pump();
		}).catch((error: unknown) => {
			console.error('Action queue: failed to follow up on saving an action', {id: action.id}, error);
		});
	}

	/** The caller settles what waits, in the same batch. */
	function insert(request: NewAction, reverses: string | null): Queued {
		nextSeq += 1;
		const action: QueuedAction = {
			id: randomHex(ID_BYTES),
			account: account().address,
			madeAt: now(),
			seq: nextSeq,
			operation: request.operation,
			description: request.description,
			progress: {kind: 'waiting'},
			serverFailures: 0,
			lastError: null,
			deferred: false,
			undone: false,
			reverses,
			retryOf: null,
		};
		const first = new Promise<FirstOutcome>((resolve) => { awaiting.set(action.id, resolve); });
		const entry: Entry = {action, saved: storage.hasStorage ? 'saving' : 'unsaved', sending: false, attempts: 0, hold: null, listWaiting: false};
		if (storage.hasStorage && !hasReadStorage) {
			unnumbered.add(action.id);
		}
		state = withEntry(state, entry);
		showInList(entry);
		save(action);
		return {id: action.id, operation: action.operation, first};
	}

	function reapply(): void {
		threadList.batch(() => {
			for (const entry of state.entries) {
				listHandles.get(entry.action.id)?.(() => false);
				showInList(entry);
			}
		});
	}

	function saveAgain(ids: Iterable<string>): void {
		for (const id of ids) {
			const action = actionOf(state, id);
			if (action !== undefined) {
				void persist(action);
			}
		}
	}

	/** Keeps seq above every saved record, moving up what was made before the first read. */
	function numberAfter(records: ReadonlyArray<readonly [string, unknown]>): void {
		const highest = records.reduce((top, [id, record]) => {
			const numbered = queuedActionSchema.pick({seq: true}).safeParse(record);
			return numbered.success && !unnumbered.has(id) ? Math.max(top, numbered.data.seq) : top;
		}, 0);
		if (!hasReadStorage && highest > 0) {
			state = renumbered(state, (action) => (unnumbered.has(action.id) ? action.seq + highest : action.seq));
			nextSeq += highest;
			saveAgain(unnumbered);
		}
		hasReadStorage = true;
		unnumbered.clear();
		nextSeq = Math.max(nextSeq, highest);
	}

	/** An Undo must never be sent before what it undoes. */
	function orderReverses(): boolean {
		const moved = new Map(misorderedReverses(state).map(({id, seq}) => [id, seq]));
		if (moved.size === 0) {
			return false;
		}
		state = renumbered(state, (action) => moved.get(action.id) ?? action.seq);
		nextSeq = Math.max(nextSeq, ...moved.values());
		saveAgain(moved.keys());
		return true;
	}

	/** Brings the queue in line with the records on the device. */
	function merge(records: ReadonlyArray<readonly [string, unknown]>, savedBefore: readonly string[], atLaunch: boolean): void {
		let isOutOfOrder = false;
		numberAfter(records);
		const fitting = records.flatMap(([id, record]): QueuedAction[] => {
			if (removed.has(id)) {
				return [];
			}
			const parsed = queuedActionSchema.safeParse(record);
			if (!parsed.success) {
				console.error('Action queue: dropping a saved action that doesn\'t fit', {id, record}, parsed.error);
				deleteStored(id);
				return [];
			}
			return [parsed.data];
		});
		// In the order made, so that each new one goes on the end of the list.
		for (const stored of fitting.sort(compareActions)) {
			const {id} = stored;
			const known = entryOf(state, id);
			if (stored.progress.kind === 'cancelled') {
				if (known !== undefined) {
					takenElsewhere(id, stored);
				}
				deleteStored(id);
			} else if (known === undefined) {
				if (stored.progress.kind === 'sent' && stored.progress.sentAt < savedThrough) {
					state = retireActions(state, [stored]);
					deleteStored(id);
					continue;
				}
				const action = atLaunch ? {...stored, deferred: true} : stored;
				const entry: Entry = {action, saved: 'saved', sending: false, attempts: 0, hold: null, listWaiting: true};
				isOutOfOrder ||= state.entries.some((other) => compareActions(other.action, action) > 0);
				state = withEntry(state, entry);
				showInList(entry);
			} else if (!known.sending && rankOf(stored.progress) > rankOf(known.action.progress)) {
				if (stored.progress.kind === 'sent') {
					takenElsewhere(id, stored);
				} else {
					state = changedEntry(state, id, (one) => ({...one, action: stored}));
				}
			} else if (!known.sending && stored.undone && !known.action.undone) {
				state = changedEntry(state, id, (one) => ({...one, action: {...one.action, undone: true}}));
			}
			// Another tab may have moved it up after reading the queue.
			if (known !== undefined && stored.seq > known.action.seq) {
				state = renumbered(state, (action) => (action.id === id ? Math.max(action.seq, stored.seq) : action.seq));
			}
		}
		const present = new Set(records.map(([id]) => id));
		for (const id of savedBefore) {
			if (!present.has(id) && entryOf(state, id)?.sending === false) {
				takenElsewhere(id, null);
			}
		}
		if (orderReverses() || isOutOfOrder) {
			reapply();
		}
	}

	async function readStorage({atLaunch = false} = {}): Promise<boolean> {
		if (!storage.hasStorage) {
			return true;
		}
		const readIn = generation;
		const savedBefore = state.entries.filter((entry) => entry.saved === 'saved').map((entry) => entry.action.id);
		const records = await storage.read();
		if (readIn !== generation) {
			return false;
		}
		if (records === null) {
			console.error('Action queue: the saved actions could not be read');
			return false;
		}
		threadList.batch(() => { merge(records, savedBefore, atLaunch); });
		changed();
		retryRemovals();
		return true;
	}

	/** Actions of another account than the one connected can never be sent. */
	function dropOtherAccounts(): void {
		const {address, status} = account();
		if (status !== 'confirmed' || address === null) {
			return;
		}
		const others = state.entries.filter((entry) => entry.action.account !== address);
		if (others.length === 0) {
			return;
		}
		console.warn('Action queue: dropping actions of another account', {count: others.length});
		threadList.batch(() => {
			for (const {action} of others) {
				state = withoutEntry(state, action.id);
				settleList(action.id, false);
				deleteStored(action.id);
				resolveFirst(action.id, {kind: 'cancelled'});
			}
		});
		const count = others.filter((entry) => isUnsent(entry.action)).length;
		if (count > 0) {
			emit({kind: 'dropped', count});
		}
		changed();
	}

	function load(): Promise<void> {
		loading ??= readStorage({atLaunch: true}).then((isRead) => {
			if (!isRead) {
				loading = null;
				return;
			}
			dropOtherAccounts();
			settleWaiting();
			pump();
		}).catch((error: unknown) => {
			loading = null;
			console.error('Action queue: failed to load the saved actions', error);
		});
		return loading;
	}

	/** Undoes an action that was never attempted, by dropping it. */
	function cancel(entry: Entry): void {
		const {action} = entry;
		state = withoutEntry(state, action.id);
		settleList(action.id, false);
		resolveFirst(action.id, {kind: 'cancelled'});
		if (action.reverses !== null) {
			setUndone(action.reverses, false);
		}
		/** Marks the record as cancelled before removing it, so as to learn whether another tab had sent it. */
		async function cancelStored(): Promise<boolean> {
			let isElsewhere = false;
			const isWritten = await storage.update(action.id, (existing) => {
				const stored = queuedActionSchema.safeParse(existing);
				if (stored.success && stored.data.progress.kind === 'waiting') {
					isElsewhere = false;
					return {...stored.data, progress: {kind: 'cancelled'} satisfies Progress};
				}
				isElsewhere = stored.success ? stored.data.progress.kind !== 'cancelled' : entry.saved === 'saved';
				return undefined;
			});
			if (!isWritten) {
				return unstored.has(action.id);
			}
			if (!isElsewhere) {
				// A record left behind is marked cancelled, so is never sent.
				await storage.remove([action.id]);
				return true;
			}
			console.warn('Action queue: another tab had already sent an undone action, so it is reversed', {id: action.id});
			threadList.batch(() => {
				queueReverse(action);
				settleWaiting();
			});
			changed();
			pump();
			return true;
		}
		removeFromDevice(action.id, cancelStored, {description: action.description, reason: 'undone'});
	}

	function setUndone(id: string, undone: boolean): void {
		state = markUndone(state, id, undone);
		const entry = entryOf(state, id);
		if (entry !== undefined) {
			void persist(entry.action);
		}
	}

	function queueReverse(action: QueuedAction): Queued[] {
		const operations = reverseOf(action.operation, sentOutcomeOf(action)) ?? [];
		setUndone(action.id, true);
		return operations.map((operation) => insert({operation, description: `Undo: ${action.description}`}, action.id));
	}

	return {
		load,

		add(actions) {
			const queued = threadList.batch(() => {
				const inserted = actions.map((request) => insert(request, null));
				settleWaiting();
				return inserted;
			});
			changed();
			pump();
			return queued;
		},

		undo(id) {
			const plan = undoPlan(state, id);
			if (plan === null) {
				return {kind: 'unavailable'};
			}
			const reverses = threadList.batch(() => {
				plan.remove.forEach(cancel);
				const queued = plan.reverse.flatMap(queueReverse);
				settleWaiting();
				return queued;
			});
			changed();
			pump();
			return {
				kind: 'undone',
				alsoUndone: plan.remove
					.filter(({action}) => action.id !== id && action.retryOf !== id)
					.map(({action}) => ({id: action.id, description: action.description})),
				reverses,
			};
		},

		canUndo: (id) => undoPlan(state, id) !== null,

		latestOn: (key) => latestActionOn(state, key),

		fateOf(id) {
			const message = failures.get(id);
			if (message !== undefined) {
				return {kind: 'failed', message};
			}
			const action = actionOf(state, id);
			if (action === undefined) {
				return {kind: 'gone'};
			}
			const outcome = sentOutcomeOf(action);
			if (outcome === null) {
				return {kind: 'elsewhere'};
			}
			return {kind: 'sent', keptThreads: keptThreadCount(outcome)};
		},

		waiting() {
			const reasons = stalled(state, context());
			return state.entries.filter((entry) => isUnsent(entry.action)).map(({action}) => {
				const plan = undoPlan(state, action.id);
				return {
					id: action.id,
					operation: action.operation,
					description: action.description,
					madeAt: action.madeAt,
					undone: action.undone,
					waitingFor: reasons.get(action.id) ?? null,
					serverFailures: action.serverFailures,
					alsoUndoes: plan === null ? null : plan.remove.map((entry) => entry.action.id).filter((id) => id !== action.id),
					lastError: action.lastError,
				};
			});
		},

		waitingCount: () => state.entries.filter((entry) => isUnsent(entry.action)).length,

		heldUpCount() {
			const reasons = stalled(state, context());
			return state.entries.filter(({action}) => isUnsent(action) && (action.deferred || reasons.has(action.id))).length;
		},

		subscribe(listener) {
			changeListeners = [...changeListeners, listener];
			return () => { changeListeners = changeListeners.filter((other) => other !== listener); };
		},

		onEvent(listener) {
			eventListeners = [...eventListeners, listener];
			return () => { eventListeners = eventListeners.filter((other) => other !== listener); };
		},

		resume() {
			retryRemovals();
			state = {...state, entries: state.entries.map((entry) => (entry.hold?.why === 'offline' ? {...entry, hold: null} : entry))};
			settleWaiting();
			changed();
			pump();
		},

		connectionChanged() {
			settleWaiting();
			// Why each waits may differ even when which ones wait doesn't.
			changed();
			pump();
		},

		accountChanged() {
			if (account().status === 'confirmed') {
				paused = null;
				state = {...state, entries: state.entries.map((entry) => (entry.hold?.why === 'later' ? entry : {...entry, hold: null}))};
				dropOtherAccounts();
			}
			settleWaiting();
			changed();
			pump();
		},

		mailboxReceived(askedAt) {
			// What isn't saved is needed no longer than the list needs it.
			retireSentBefore(askedAt, (entry) => entry.saved === 'unsaved');
		},

		mailboxSaved(askedAt) {
			savedThrough = Math.max(savedThrough, askedAt);
			retireSentBefore(askedAt, () => true);
		},

		async sync() {
			if (await readStorage()) {
				dropOtherAccounts();
				settleWaiting();
				pump();
			}
		},

		discard() {
			const count = state.entries.filter((entry) => isUnsent(entry.action)).length;
			generation += 1;
			const ids = state.entries.map((entry) => entry.action.id);
			state = {entries: [], retired: new Map()};
			threadList.batch(() => { ids.forEach((id) => settleList(id, false)); });
			listHandles.clear();
			[...awaiting.keys()].forEach((id) => resolveFirst(id, {kind: 'cancelled'}));
			failures.clear();
			removals.forEach((removal) => removal.cancelTimer?.());
			removals.clear();
			unstored.clear();
			hasReadStorage = false;
			unnumbered.clear();
			loading = null;
			savedThrough = 0;
			paused = null;
			sentSinceSummary = 0;
			drainFailures = [];
			cancelRetryTimer();
			cancelRetryTimer = () => {};
			wake();
			changed();
			return count;
		},

		reapply,
	};
}
