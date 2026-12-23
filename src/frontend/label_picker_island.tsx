import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { getLabelButtonStyle, getLabelDisplayName } from './label_picker_presenter.js';
import type { SeenBundle, SeenThread } from './seen_thread.js';

interface Label {
	id: string;
	name: string;
	type: 'system' | 'user';
	hue?: number;
}

interface Notify {
	error?: (msg: string) => void;
}

/** What is being labelled, with what the user had seen of it when they asked. */
type LabelTarget =
	| { readonly kind: 'thread'; readonly threadId: string; readonly seen: SeenThread | null }
	| { readonly kind: 'bundle'; readonly bundleId: string; readonly seen: SeenBundle };

interface LabelPickerState {
	labels: Label[];
	target: LabelTarget | null;
}

interface LabelPickerAppProps {
	notify: Notify | undefined;
	onDismiss: (() => void) | undefined;
	onMoveThread: ((threadId: string, labelId: string, seen: SeenThread | null) => Promise<{ ok: boolean } | undefined>) | undefined;
	onMoveBundle: ((bundleId: string, labelId: string, seen: SeenBundle) => Promise<void>) | undefined;
	state: LabelPickerState;
}

function LabelPickerApp({ notify, onDismiss, onMoveThread, onMoveBundle, state }: LabelPickerAppProps) {
	const [pendingLabelId, setPendingLabelId] = useState('');
	const [filterText, setFilterText] = useState('');
	const hasTarget = state.target !== null;

	async function handleLabelClick(labelId: string) {
		const { target } = state;
		if (target === null) {
			notify?.error?.('Missing thread or bundle id.');
			return;
		}
		setPendingLabelId(labelId);
		try {
			// The move removes the row right away, so close the picker now rather than after the
			// server responds; a failure brings the row back and is reported through the messenger.
			const pending = target.kind === 'bundle'
				? onMoveBundle?.(target.bundleId, labelId, target.seen)
				: onMoveThread?.(target.threadId, labelId, target.seen);
			onDismiss?.();
			await pending;
		} catch (error: unknown) {
			const message = error instanceof Error && error.message
				? error.message
				: 'Failed to apply label.';
			notify?.error?.(message);
		} finally {
			setPendingLabelId('');
		}
	}

	if (state.labels.length === 0) {
		return <p className="text-body-secondary">No visible labels available.</p>;
	}

	const lowerFilter = filterText.toLowerCase();

	return (
		<div className="label-picker-app">
			<input
				autoFocus
				className="form-control mb-2"
				onChange={(e) => setFilterText(e.target.value)}
				placeholder="Filter labels..."
				type="text"
				value={filterText}
			/>
			<div className="label-picker-grid">
				{state.labels.map((label) => {
					const matches = !filterText || getLabelDisplayName(label).toLowerCase().includes(lowerFilter);
					const dimmedClass = matches ? '' : ' label-picker-dimmed';
					return (
						<button
							className={`btn ${label.type === 'system' ? 'btn-warning' : ''}${dimmedClass}`}
							data-label-id={label.id}
							disabled={!hasTarget || pendingLabelId.length > 0}
							key={label.id}
							onClick={() => handleLabelClick(label.id)}
							style={getLabelButtonStyle(label)}
							type="button"
						>
							{pendingLabelId === label.id ? 'Working...' : getLabelDisplayName(label)}
						</button>
					);
				})}
			</div>
		</div>
	);
}

interface MountLabelPickerIslandDeps {
	container: Element;
	notify?: Notify;
	onDismiss?: () => void;
	onMoveThread?: (threadId: string, labelId: string, seen: SeenThread | null) => Promise<{ ok: boolean } | undefined>;
	onMoveBundle?: (bundleId: string, labelId: string, seen: SeenBundle) => Promise<void>;
}

export function mountLabelPickerIsland({ container, notify, onDismiss, onMoveThread, onMoveBundle }: MountLabelPickerIslandDeps) {
	const root = createRoot(container);
	const state: LabelPickerState = {
		labels: [],
		target: null,
	};
	let openCount = 0;

	function renderApp() {
		root.render(
			<LabelPickerApp
				key={openCount}
				notify={notify}
				onDismiss={onDismiss}
				onMoveThread={onMoveThread}
				onMoveBundle={onMoveBundle}
				state={state}
			/>
		);
	}

	renderApp();

	return {
		clear() {
			state.target = null;
			renderApp();
		},
		open({ labels, threadId, seen }: { labels?: Label[]; threadId?: string | null; seen: SeenThread | null }) {
			state.labels = Array.isArray(labels) ? labels : [];
			state.target = threadId ? { kind: 'thread', threadId, seen } : null;
			openCount++;
			renderApp();
		},
		openForBundle({ labels, bundleId, seen }: { labels?: Label[]; bundleId: string; seen: SeenBundle }) {
			state.labels = Array.isArray(labels) ? labels : [];
			state.target = { kind: 'bundle', bundleId, seen };
			openCount++;
			renderApp();
		},
		setLabels(labels: Label[]) {
			state.labels = Array.isArray(labels) ? labels : [];
			renderApp();
		},
		unmount() {
			root.unmount();
		},
	};
}
