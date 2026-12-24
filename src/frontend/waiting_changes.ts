/** What the dialog of changes waiting to be sent shows, and what it does with an Undo. */
import type {ActionQueue, Fate, WaitingChange} from './action_queue.js';
import type {Operation} from './action_operations.js';
import {threadCount} from './display_format.js';
import {timeOf} from './mail_age_line.js';

/** Changes are sent several a second, so the dialog doesn't follow each one at once. */
export const REFRESH_DELAY_MS = 100;
/** An Undo moves the next row under the finger, where a second tap would undo that too. */
export const REPEAT_TAP_MS = 500;

export interface WaitingRow {
	readonly id: string;
	readonly description: string;
	readonly madeAt: string;
	readonly problem: string | null;
	readonly undo:
		| {readonly kind: 'available'; readonly alsoUndoes: string | null}
		| {readonly kind: 'unavailable'; readonly reason: string};
	/** What became of one that stopped waiting while the dialog was open; null while it waits. */
	readonly done: string | null;
}

/** null if the row should just go. */
function doneText(fate: Fate): string | null {
	switch (fate.kind) {
		case 'sent':
			return fate.keptThreads === 0 ? 'Sent' : `Sent, but ${threadCount(fate.keptThreads)} stayed in the inbox`;
		case 'failed':
			return `Not sent: ${fate.message}`;
		case 'elsewhere':
			return 'Dealt with in another tab';
		case 'gone':
			return null;
	}
}

/**
 * The rows now, given those shown before. One that was sent or failed keeps its
 * place, so that no other row moves under the finger; new ones go on top.
 */
export function heldRows(before: readonly WaitingRow[], waiting: readonly WaitingRow[], fateOf: (id: string) => Fate): WaitingRow[] {
	const current = new Map(waiting.map((row) => [row.id, row]));
	const known = new Set(before.map((row) => row.id));
	return [
		...waiting.filter((row) => !known.has(row.id)),
		...before.flatMap((row): WaitingRow[] => {
			const now = current.get(row.id);
			if (now !== undefined) {
				return [now];
			}
			if (row.done !== null) {
				return [row];
			}
			const done = doneText(fateOf(row.id));
			return done === null ? [] : [{...row, done}];
		}),
	];
}

function problemOf({waitingFor, serverFailures, lastError}: WaitingChange): string | null {
	if (waitingFor === 'sign-in') {
		return 'Waiting for you to sign in to Google again.';
	}
	if (serverFailures > 0) {
		const times = serverFailures === 1 ? 'once' : `${serverFailures} times`;
		return `Failed ${times}, will be tried again.${lastError === null ? '' : ` Last error: ${lastError}`}`;
	}
	return lastError === null ? null : `Last try failed: ${lastError}`;
}

/** Newest first. changes are in the order made. */
export function waitingRows(changes: readonly WaitingChange[], now: number): WaitingRow[] {
	const descriptions = new Map(changes.map((change) => [change.id, change.description]));
	function undoOf({undone, alsoUndoes}: WaitingChange): WaitingRow['undo'] {
		if (alsoUndoes === null) {
			return {kind: 'unavailable', reason: undone ? 'It is being undone.' : "It may already have been sent, and can't be reversed."};
		}
		const others = alsoUndoes.flatMap((id) => descriptions.get(id) ?? []);
		return {kind: 'available', alsoUndoes: others.length === 0 ? null : `Also undoes: ${others.join(', ')}`};
	}
	return changes.map((change): WaitingRow => ({
		id: change.id,
		description: change.description,
		madeAt: timeOf(change.madeAt, now),
		problem: problemOf(change),
		undo: undoOf(change),
		done: null,
	})).reverse();
}

/** The row whose Undo button had the focus last. */
export interface FocusedRow {
	readonly id: string;
	readonly index: number;
}

/**
 * Where the focus belongs now: null to leave it, a row's Undo button if the one
 * that had it can no longer be used, or the dialog if there is none to use.
 */
export function focusTarget(rows: readonly WaitingRow[], focused: FocusedRow): {readonly kind: 'row'; readonly id: string} | {readonly kind: 'dialog'} | null {
	const usable = (row: WaitingRow): boolean => row.done === null && row.undo.kind === 'available';
	if (rows.some((row) => row.id === focused.id && usable(row))) {
		return null;
	}
	// The row now in its place or below, else the nearest above.
	const next = rows.slice(focused.index).find(usable) ?? rows.slice(0, focused.index).reverse().find(usable);
	return next === undefined ? {kind: 'dialog'} : {kind: 'row', id: next.id};
}

export function createWaitingChanges({queue, undo, now, setTimer, show}: {
	queue: Pick<ActionQueue, 'waiting' | 'subscribe' | 'fateOf'>;
	/** Undoes it and announces how that went. */
	undo: (id: string, operation: Operation) => Promise<void>;
	now: () => number;
	/** Returns what cancels the timer. */
	setTimer: (callback: () => void, delayMs: number) => () => void;
	show: (rows: readonly WaitingRow[]) => void;
}) {
	let shown: readonly WaitingChange[] = [];
	let rows: readonly WaitingRow[] = [];
	let unsubscribe = function(): void {};
	/** Cancels the refresh to come; null if none is. */
	let cancelRefresh: (() => void) | null = null;
	let lastUndoAt = -Infinity;

	function refresh(): void {
		cancelRefresh?.();
		cancelRefresh = null;
		shown = queue.waiting();
		rows = heldRows(rows, waitingRows(shown, now()), queue.fateOf);
		show(rows);
	}

	function close(): void {
		unsubscribe();
		unsubscribe = function() {};
		cancelRefresh?.();
		cancelRefresh = null;
	}

	return {
		/** Shows the changes, and keeps them up to date until closed. */
		open(): void {
			close();
			rows = [];
			unsubscribe = queue.subscribe(function() {
				cancelRefresh ??= setTimer(refresh, REFRESH_DELAY_MS);
			});
			refresh();
		},
		close,
		undo(id: string): void {
			const change = shown.find((one) => one.id === id);
			// Negative once the clock is set back.
			const sinceLast = now() - lastUndoAt;
			if (change === undefined || (sinceLast >= 0 && sinceLast < REPEAT_TAP_MS)) {
				console.info('Waiting changes: ignoring a repeated tap on Undo', {id});
				return;
			}
			lastUndoAt = now();
			undo(change.id, change.operation).catch(function(error: unknown) {
				console.error('Waiting changes: Undo failed', {id, operation: change.operation, description: change.description}, error);
			});
			refresh();
		},
	};
}
