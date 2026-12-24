import React, { memo, useLayoutEffect, useRef, type RefObject } from 'react';
import { createRoot } from 'react-dom/client';
import { focusTarget, type FocusedRow, type WaitingRow } from './waiting_changes.js';

interface RowProps {
	id: string;
	index: number;
	description: string;
	madeAt: string;
	problem: string | null;
	alsoUndoes: string | null;
	unavailable: string | null;
	done: string | null;
	onUndo: (id: string) => void;
	onFocusRow: (row: FocusedRow) => void;
}

/** Given only plain values, so that an unchanged row isn't rendered again. */
const Row = memo(function Row({ id, index, description, madeAt, problem, alsoUndoes, unavailable, done, onUndo, onFocusRow }: RowProps) {
	const noteId = `waiting-note-${id}`;
	const note = unavailable ?? alsoUndoes;
	return (
		<li className={done === null ? 'list-group-item waiting-change' : 'list-group-item waiting-change waiting-change-done'} data-change-id={id}>
			<div className="waiting-change-text">
				<div className="waiting-change-description">{description}</div>
				<div className="small text-body-secondary waiting-change-time">{done === null ? madeAt : `${madeAt} · ${done}`}</div>
				{problem === null ? null : <div className={`small text-danger waiting-change-problem${done === null ? '' : ' invisible'}`}>{problem}</div>}
				{note === null ? null : <div id={noteId} className={`small text-body-secondary waiting-change-note${done === null ? '' : ' invisible'}`}>{note}</div>}
			</div>
			<button
				type="button"
				className="btn btn-outline-secondary waiting-change-undo"
				aria-label={`Undo ${description}`}
				aria-describedby={note === null ? undefined : noteId}
				disabled={unavailable !== null || done !== null}
				onClick={() => { onUndo(id); }}
				onFocus={() => { onFocusRow({ id, index }); }}
			>
				Undo
			</button>
		</li>
	);
});

interface ListProps {
	rows: readonly WaitingRow[];
	onUndo: (id: string) => void;
	onFocusRow?: (row: FocusedRow) => void;
}

const ignoreFocus = function(): void {};

export function WaitingChangesList({ rows, onUndo, onFocusRow = ignoreFocus }: ListProps) {
	if (rows.length === 0) {
		return <p className="waiting-changes-empty mb-0">Nothing is waiting.</p>;
	}
	return (
		<ul className="list-group list-group-flush waiting-changes">
			{rows.map((row, index) => (
				<Row
					key={row.id}
					id={row.id}
					index={index}
					description={row.description}
					madeAt={row.madeAt}
					problem={row.problem}
					alsoUndoes={row.undo.kind === 'available' ? row.undo.alsoUndoes : null}
					unavailable={row.undo.kind === 'unavailable' ? row.undo.reason : null}
					done={row.done}
					onUndo={onUndo}
					onFocusRow={onFocusRow}
				/>
			))}
		</ul>
	);
}

/** Keeps the focus in the dialog when the focused row goes. */
function useFocusKept(container: RefObject<HTMLDivElement | null>, rows: readonly WaitingRow[]): (row: FocusedRow) => void {
	const focused = useRef<FocusedRow | null>(null);
	useLayoutEffect(() => {
		const element = container.current;
		const active = document.activeElement;
		// Only if it was lost: not taken from, say, the close button.
		const isLost = active === null || active === document.body
			|| (element !== null && element.contains(active) && active instanceof HTMLButtonElement && active.disabled);
		if (element === null || focused.current === null || !isLost) {
			return;
		}
		const target = focusTarget(rows, focused.current);
		if (target?.kind === 'row') {
			element.querySelector<HTMLButtonElement>(`[data-change-id="${target.id}"] button`)?.focus({ preventScroll: true });
		} else if (target?.kind === 'dialog') {
			focused.current = null;
			element.closest<HTMLElement>('.modal')?.focus({ preventScroll: true });
		}
	}, [container, rows]);
	const remember = useRef((row: FocusedRow) => { focused.current = row; });
	return remember.current;
}

function WaitingChangesApp({ rows, onUndo }: { rows: readonly WaitingRow[]; onUndo: (id: string) => void }) {
	const container = useRef<HTMLDivElement>(null);
	const onFocusRow = useFocusKept(container, rows);
	return (
		<div ref={container}>
			<WaitingChangesList rows={rows} onUndo={onUndo} onFocusRow={onFocusRow} />
		</div>
	);
}

export interface WaitingChangesIsland {
	show(rows: readonly WaitingRow[]): void;
	clear(): void;
}

export function mountWaitingChangesIsland({ container, onUndo }: { container: Element; onUndo: (id: string) => void }): WaitingChangesIsland {
	const root = createRoot(container);
	return {
		show(rows) {
			root.render(<WaitingChangesApp rows={rows} onUndo={onUndo} />);
		},
		clear() {
			root.render(null);
		},
	};
}
