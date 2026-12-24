import React, { useState, useRef, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { formatPrettyTimestamp } from './display_format.js';
import {
	formatGroupReadTimeStats,
	formatReadTime,
	getThreadMainDisplayedLabelIds,
	getLabelName,
	quickDealOrder,
} from './thread_list_presenter.js';
import { AddSenderRuleButton } from './add_sender_rule_button.js';
import { formatPerson } from './person_presenter.js';
import { uniqBy } from '../../helpers/arrays.js';
import { animatingRowKey, goneItems, groupsWithAnimatingRows, itemKey, type AnimatingRow } from './animating_rows.js';
import {
	type ThreadOpenPayload,
	type NoReplyNeededPayload,
	type SetStarredPayload,
} from './thread_grouping.js';
import type { BundleSummaryDto, PersonDto, ThreadGroupDto, ThreadRowItem, ThreadSummaryDto } from '../shared/types/thread.js';
import type { ThreadListView } from '../shared/mailbox.js';
import { AWAITING_REPLY_GROUP } from '../shared/types/grouping_rules.js';
import { isInInbox } from '../shared/labels.js';

interface LabelInfo {
	id: string;
	name: string;
}

interface LaterPickerPayload {
	threadId: string;
	subject: string;
}

interface BundleLaterPickerPayload {
	bundleId: string;
}

function renderParticipants(people: PersonDto[]): string {
	return (people || []).map(function(p) {
		return p && p.name ? p.name : '';
	}).filter(Boolean).join(' ');
}

function renderCountSuffix(items: unknown[], subtractAmount: number): string {
	const count = Math.max((items || []).length - subtractAmount, 0);
	return count <= 0 ? '' : ' (and ' + count + ' more)';
}

interface SenderSummaryProps {
	senders: PersonDto[];
	title: string;
	onAddSenderRule: (senderEmail: string) => void;
}

/** Shows the first sender, how many others there are, and the grouping-rule button. */
function SenderSummary({ senders, title, onAddSenderRule }: SenderSummaryProps) {
	return (
		<React.Fragment>
			<span className="senders" title={title}>
				{formatPerson(senders[0])}
				{senders.length > 1 ? renderCountSuffix(senders, 1) : ''}
			</span>
			<AddSenderRuleButton person={senders[0]} onAddSenderRule={onAddSenderRule} />
		</React.Fragment>
	);
}

/** Shown on rows raised by the follow-up reminder. */
function AwaitingReplyIcon() {
	return <span className="bi bi-hourglass-split awaiting-reply-icon" title="Awaiting reply" aria-label="Awaiting reply" style={{marginRight: '6px'}}></span>;
}

// Body text color rather than Gmail's gold: gold is hard to tell filled from
// outlined on the yellow background of updated threads.
const STAR_STYLE = {marginRight: '6px', color: 'var(--bs-body-color)'};
const STAR_PENDING_STYLE = { ...STAR_STYLE, opacity: 0.5 };

/** A thread's star; clicking it stars or unstars the thread. */
function StarToggle({ threadId, starred, pending, onSetStarred }: { threadId: string; starred: boolean; pending: boolean; onSetStarred: (payload: SetStarredPayload) => void }) {
	const pendingTitle = starred ? 'Starring…' : 'Unstarring…';
	const idleTitle = starred ? 'Unstar' : 'Star';
	const title = pending ? pendingTitle : idleTitle;
	return (
		<button
			type="button"
			className="btn btn-link p-0 align-baseline star-toggle"
			title={title}
			aria-label={title}
			aria-pressed={starred}
			style={pending ? STAR_PENDING_STYLE : STAR_STYLE}
			aria-disabled={pending}
			// Ignored while pending: a second request racing the first could land on the server out of order.
			onClick={function(e) { e.stopPropagation(); if (!pending) { onSetStarred({ threadId: threadId, starred: !starred }); } }}
		>
			<span className={starred ? 'bi bi-star-fill' : 'bi bi-star'}></span>
		</button>
	);
}

/** Shown on bundles with a starred member; bundles can't be starred themselves. */
function StarredIcon() {
	return <span className="bi bi-star-fill starred-icon" title="Starred" aria-label="Starred" style={STAR_STYLE}></span>;
}

/**
 * A row that is animating out takes no input: its buttons are still on screen,
 * and another tap on them would act again. inert stops the pointer and the
 * keyboard; the capture handler also stops clicks made by scripts.
 */
export function leavingRowProps(isRemoving: boolean): Pick<React.HTMLAttributes<HTMLElement>, 'inert' | 'onClickCapture'> {
	return isRemoving ? { inert: true, onClickCapture: ignoreClick } : {};
}

function ignoreClick(e: React.MouseEvent): void {
	e.preventDefault();
	e.stopPropagation();
}

interface ThreadRowProps {
	thread: ThreadSummaryDto;
	labels: LabelInfo[];
	/** A star change for this thread is awaiting the server's answer. */
	starPending: boolean;
	isRemoving: boolean;
	/** Offer "No reply needed": the row is raised and shown in "Awaiting reply". */
	showNoReplyNeeded: boolean;
	showCheckbox?: boolean;
	isSelected?: boolean;
	onAddSenderRule: (senderEmail: string) => void;
	onArchive: (threadId: string) => void;
	onDelete: (threadId: string) => void;
	onMarkSpam: (threadId: string) => void;
	onNoReplyNeeded: (payload: NoReplyNeededPayload) => void;
	onOpenLaterPicker: (payload: LaterPickerPayload) => void;
	onOpenLabelPicker: (payload: LaterPickerPayload) => void;
	onOpenThread: (payload: ThreadOpenPayload) => void;
	onSetStarred: (payload: SetStarredPayload) => void;
	onToggleSelect?: (threadId: string) => void;
	onDebugGrouping: (item: ThreadRowItem) => void;
}

/**
 * Collapses the row while it animates out. Clears the inline styles if the row stops
 * being removed (e.g. the removal failed), so it shows again.
 */
function useCollapseWhileRemoving(rowRef: React.RefObject<HTMLDivElement | null>, isRemoving: boolean): void {
	useEffect(function() {
		const el = rowRef.current;
		if (!isRemoving || !el) {
			return;
		}
		const height = el.offsetHeight;
		el.style.height = height + 'px';
		el.style.overflow = 'hidden';
		// Force reflow so the explicit height is applied before the transition starts
		void el.offsetHeight;
		el.style.transition = 'height 0.4s ease-out, opacity 0.4s ease-out, margin-bottom 0.4s, border-bottom-width 0.4s';
		el.style.height = '0';
		el.style.opacity = '0';
		el.style.marginBottom = '0';
		el.style.borderBottomWidth = '0';
		return function() {
			el.style.removeProperty('height');
			el.style.removeProperty('overflow');
			el.style.removeProperty('transition');
			el.style.removeProperty('opacity');
			el.style.removeProperty('margin-bottom');
			el.style.removeProperty('border-bottom-width');
		};
	}, [isRemoving]);
}

function ThreadRow({ thread, labels, starPending, isRemoving, showNoReplyNeeded, showCheckbox, isSelected, onAddSenderRule, onArchive, onDelete, onMarkSpam, onNoReplyNeeded, onOpenLaterPicker, onOpenLabelPicker, onOpenThread, onSetStarred, onToggleSelect, onDebugGrouping }: ThreadRowProps) {
	const rowRef = useRef<HTMLDivElement>(null);

	useCollapseWhileRemoving(rowRef, isRemoving);

	const senders = Array.isArray(thread.senders) ? thread.senders : [];
	const receivers = Array.isArray(thread.receivers) ? thread.receivers : [];
	const mainDisplayedLabelIds = getThreadMainDisplayedLabelIds(thread);
	// Done, Delete, Label and Spam are only offered for a thread in the inbox, as
	// their Undo puts it back there; one outside it is only listed because it is
	// awaiting a reply.
	const inInbox = isInInbox(thread);

	function handleRowClick(e: React.MouseEvent<HTMLDivElement>) {
		e.stopPropagation();
		if ((e.target as Element).closest('button, a, input, select, textarea, label')) {
			return;
		}
		if (showCheckbox && onToggleSelect) {
			onToggleSelect(thread.threadId);
			return;
		}
		onOpenThread({
			threadId: thread.threadId,
			subject: thread.subject || '',
			snippet: thread.snippet || '',
			senders: senders,
			receivers: receivers,
			inInbox: inInbox,
		});
	}

	return (
		<div
			ref={rowRef}
			className={'thread visibility-' + (thread.visibility || '')}
			data-thread-id={thread.threadId}
			onClick={handleRowClick}
			{...leavingRowProps(isRemoving)}
		>
			<div className="row">
				<div className="col-10">
					{showCheckbox ? (
						<input
							type="checkbox"
							checked={isSelected || false}
							onChange={function() { onToggleSelect?.(thread.threadId); }}
							onClick={function(e) { e.stopPropagation(); }}
							style={{marginRight: '8px'}}
						/>
					) : null}
					<StarToggle threadId={thread.threadId} starred={thread.starred} pending={starPending} onSetStarred={onSetStarred} />
					{thread.awaitingReply ? <AwaitingReplyIcon /> : null}
					<strong>From&nbsp;</strong>
					<SenderSummary
						senders={senders}
						title={renderParticipants(senders)}
						onAddSenderRule={onAddSenderRule}
					/>
					{receivers[0] && receivers[0].name ? (
						<React.Fragment>
							<strong>To&nbsp;</strong>
							<span className="receivers" title={renderParticipants(receivers)}>
								{receivers[0].name}
								{receivers.length > 1 ? renderCountSuffix(receivers, 1) : ''}
							</span>
						</React.Fragment>
					) : null}
				</div>
				<div className="col-2">
					{(thread.messageIds || []).length}
					<span className="bi bi-envelope-fill"></span>&nbsp;
					{formatPrettyTimestamp(thread.lastUpdated)}
				</div>
			</div>
			<div className="row">
				<div className="col-10">
					<strong className="subject">{thread.subject || ''}</strong>
					<span>
						{mainDisplayedLabelIds.map(function(labelId: string) {
							return (
								<span key={labelId} className="badge rounded-pill text-bg-secondary">
									{getLabelName(labelId, labels) as string}
								</span>
							);
						})}
					</span>
					<p className="snippet">{thread.snippet || ''}</p>
				</div>
				<div className="col-2">
					<small>Total:</small>
					<span className="bi bi-clock"></span>{' '}
					{formatReadTime(thread.totalTimeToReadSeconds) as string}
					<br />
					<small>Recent:</small>
					<span className="bi bi-clock"></span>{' '}
					{formatReadTime(thread.recentMessageReadTimeSeconds) as string}
					<br />
					{!showCheckbox ? (
						<React.Fragment>
							{showNoReplyNeeded ? (
								<button
									className="btn btn-sm btn-outline-success no-reply-needed"
									title="No reply needed"
									onClick={function(e) { e.stopPropagation(); onNoReplyNeeded({ threadId: thread.threadId }); }}
								>
									<span className="bi bi-hourglass-bottom"></span>
								</button>
							) : null}
							{inInbox ? (
								<React.Fragment>
									<button
										className="btn btn-sm btn-success archive-thread"
										title="Done"
										onClick={function(e) { e.stopPropagation(); onArchive(thread.threadId); }}
									>
										<span className="bi bi-check-lg"></span>
									</button>
									<button
										className="btn btn-sm btn-danger delete"
										title="Delete"
										onClick={function(e) { e.stopPropagation(); onDelete(thread.threadId); }}
									>
										<span className="bi bi-x-lg"></span>
									</button>
								</React.Fragment>
							) : null}
							<button
								className="btn btn-sm btn-warning later"
								title="Later"
								onClick={function(e) { e.stopPropagation(); onOpenLaterPicker({ threadId: thread.threadId, subject: thread.subject || '' }); }}
							>
								<span className="bi bi-clock"></span>
							</button>
							{inInbox ? (
								<React.Fragment>
									<button
										className="btn btn-sm btn-primary label-thread"
										title="Label"
										onClick={function(e) { e.stopPropagation(); onOpenLabelPicker({ threadId: thread.threadId, subject: thread.subject || '' }); }}
									>
										<span className="bi bi-list-ul"></span>
									</button>
									<button
										className="btn btn-sm btn-info mark-spam"
										title="Report spam"
										onClick={function(e) { e.stopPropagation(); onMarkSpam(thread.threadId); }}
									>
										<span className="bi bi-slash-circle"></span>
									</button>
								</React.Fragment>
							) : null}
							<a
								className="btn btn-sm btn-outline-secondary view-on-gmail"
								title="View on Gmail"
								href={'https://mail.google.com/mail/u/0/#inbox/' + thread.threadId}
								target="_blank"
								rel="noreferrer"
								onClick={function(e) { e.stopPropagation(); }}
							>
								<span className="bi bi-three-dots"></span>
							</a>
							<button
								className="btn btn-sm btn-outline-secondary debug-grouping"
								title="Debug grouping rules"
								onClick={function(e) { e.stopPropagation(); onDebugGrouping(thread); }}
							>
								<span className="bi bi-search"></span>
							</button>
						</React.Fragment>
					) : null}
				</div>
			</div>
		</div>
	);
}

interface BundleRowProps {
	bundle: BundleSummaryDto;
	isExpanded: boolean;
	isRemoving: boolean;
	children?: React.ReactNode;
	showCheckbox?: boolean;
	isSelected?: boolean;
	onAddSenderRule: (senderEmail: string) => void;
	onArchive: (bundleId: string) => void;
	onEdit: (bundle: BundleSummaryDto) => void;
	onOpenLaterPicker: (payload: BundleLaterPickerPayload) => void;
	onOpenLabelPicker: (payload: BundleLaterPickerPayload) => void;
	onUngroup: (bundleId: string) => void;
	onToggleExpand: (bundleId: string) => void;
	onToggleSelectBundle?: (bundle: BundleSummaryDto) => void;
	onDebugGrouping: (item: ThreadRowItem) => void;
}

function BundleRow({ bundle, isExpanded, isRemoving, children, showCheckbox, isSelected, onAddSenderRule, onArchive, onEdit, onOpenLaterPicker, onOpenLabelPicker, onUngroup, onToggleExpand, onToggleSelectBundle, onDebugGrouping }: BundleRowProps) {
	const rowRef = useRef<HTMLDivElement>(null);

	useCollapseWhileRemoving(rowRef, isRemoving);

	const senders = Array.isArray(bundle.senders) ? bundle.senders : [];
	// Archive all and Label all only act on members in the inbox.
	const hasInboxMember = bundle.memberThreads.some(isInInbox);

	function handleRowClick(e: React.MouseEvent<HTMLDivElement>) {
		if ((e.target as Element).closest('button, a, input, select, textarea, label')) {
			return;
		}
		if (showCheckbox && onToggleSelectBundle) {
			onToggleSelectBundle(bundle);
			return;
		}
		onToggleExpand(bundle.bundleId);
	}

	return (
		<div
			ref={rowRef}
			className={'thread bundle visibility-' + (bundle.visibility || '')}
			data-bundle-id={bundle.bundleId}
			onClick={handleRowClick}
			{...leavingRowProps(isRemoving)}
		>
			<div className="row">
				<div className="col-10">
					{showCheckbox ? (
						<input
							type="checkbox"
							checked={isSelected || false}
							onChange={function() { onToggleSelectBundle?.(bundle); }}
							onClick={function(e) { e.stopPropagation(); }}
							style={{marginRight: '8px'}}
						/>
					) : null}
					{bundle.starred ? <StarredIcon /> : null}
					{bundle.awaitingReply ? <AwaitingReplyIcon /> : null}
					<span className="bi bi-files" title="Bundle" style={{marginRight: '6px'}}></span>
					<strong>From&nbsp;</strong>
					<SenderSummary
						senders={senders}
						title={senders.map(formatPerson).join(', ')}
						onAddSenderRule={onAddSenderRule}
					/>
					<span className="badge rounded-pill text-bg-secondary" style={{marginLeft: '6px'}}>{bundle.threadCount} threads</span>
				</div>
				<div className="col-2">
					<span className="bi bi-folder2-open"></span>&nbsp;
					{formatPrettyTimestamp(bundle.lastUpdated)}
				</div>
			</div>
			<div className="row">
				<div className="col-10">
					{bundle.subject ? <strong className="subject">{bundle.subject}</strong> : null}
					{bundle.snippet ? <p className="snippet">{bundle.snippet}</p> : null}
				</div>
				<div className="col-2">
					<small>Total:</small>
					<span className="bi bi-clock"></span>{' '}
					{formatReadTime(bundle.totalTimeToReadSeconds) as string}
					<br />
					<small>Recent:</small>
					<span className="bi bi-clock"></span>{' '}
					{formatReadTime(bundle.recentMessageReadTimeSeconds) as string}
					<br />
					{hasInboxMember ? (
						<button
							className="btn btn-sm btn-success archive-thread"
							title="Archive all"
							onClick={function(e) { e.stopPropagation(); onArchive(bundle.bundleId); }}
						>
							<span className="bi bi-check-lg"></span>
						</button>
					) : null}
					<button
						className="btn btn-sm btn-warning later"
						title="Later"
						onClick={function(e) { e.stopPropagation(); onOpenLaterPicker({ bundleId: bundle.bundleId }); }}
					>
						<span className="bi bi-clock"></span>
					</button>
					{hasInboxMember ? (
						<button
							className="btn btn-sm btn-primary label-bundle"
							title="Label all"
							onClick={function(e) { e.stopPropagation(); onOpenLabelPicker({ bundleId: bundle.bundleId }); }}
						>
							<span className="bi bi-list-ul"></span>
						</button>
					) : null}
					<button
						className="btn btn-sm btn-info"
						title="Edit bundle membership"
						onClick={function(e) { e.stopPropagation(); onEdit(bundle); }}
					>
						<span className="bi bi-pencil-fill"></span>
					</button>
					<button
						className="btn btn-sm btn-outline-secondary"
						title="Ungroup"
						onClick={function(e) { e.stopPropagation(); onUngroup(bundle.bundleId); }}
					>
						<span className="bi bi-scissors"></span>
					</button>
					<button
						className="btn btn-sm btn-outline-secondary debug-grouping"
						title="Debug grouping rules"
						onClick={function(e) { e.stopPropagation(); onDebugGrouping(bundle); }}
					>
						<span className="bi bi-search"></span>
					</button>
				</div>
			</div>
			{isExpanded && children ? (
				<div className="bundle-expanded-threads" style={{borderTop: '1px solid #ddd', borderLeft: '3px solid #aaa', marginTop: '4px', marginLeft: '16px', paddingLeft: '12px'}}>
					{children}
				</div>
			) : null}
		</div>
	);
}

interface SelectionBarProps {
	selectedCount: number;
	editingBundleId: string | null;
	onBundle: () => void;
	onCancel: () => void;
}

function SelectionBar({ selectedCount, editingBundleId, onBundle, onCancel }: SelectionBarProps) {
	const isEditing = Boolean(editingBundleId);
	return (
		<div className="selection-bar" style={{padding: '8px', background: '#f5f5f5', borderBottom: '1px solid #ddd', display: 'flex', alignItems: 'center', gap: '8px'}}>
			<span>{selectedCount} selected</span>
			<button
				className="btn btn-sm btn-primary"
				disabled={selectedCount < 2}
				onClick={onBundle}
			>
				<span className="bi bi-files"></span>
				{isEditing
					? ' Update Bundle (' + selectedCount + ')'
					: ' Bundle (' + selectedCount + ')'}
			</button>
			<button className="btn btn-sm btn-outline-secondary" onClick={onCancel}>Cancel</button>
		</div>
	);
}

function groupElementId(groupIdx: number): string {
	return 'thread-group-' + groupIdx;
}

interface GroupNavEntry {
	label: string;
	stats: string;
}

interface GroupNavProps {
	groups: readonly GroupNavEntry[];
	/** Scrolls the list so the group's header sits just below the sticky list header. */
	onSelectGroup: (groupIdx: number) => void;
}

/** Side panel of group names and read times; styles.css only shows it on wide screens. */
function GroupNav({ groups, onSelectGroup }: GroupNavProps) {
	return (
		<nav className="group-nav" aria-label="Email groups">
			<ul className="list-unstyled">
				{groups.map(function(group, groupIdx) {
					return (
						<li key={groupIdx}>
							<a
								href={'#' + groupElementId(groupIdx)}
								onClick={function(e) { e.preventDefault(); onSelectGroup(groupIdx); }}
							>
								{group.label}
							</a>
							<small className="group-nav-stats">{group.stats}</small>
						</li>
					);
				})}
			</ul>
		</nav>
	);
}

interface ThreadListAppProps {
	groups: readonly ThreadGroupDto[];
	labels: LabelInfo[];
	pendingStarThreadIds: ReadonlySet<string>;
	removingThreadIds: Set<string>;
	removingBundleIds: Set<string>;
	onAddSenderRule: (senderEmail: string) => void;
	onArchive: (threadId: string) => void;
	onDelete: (threadId: string) => void;
	onMarkSpam: (threadId: string) => void;
	onNoReplyNeeded: (payload: NoReplyNeededPayload) => void;
	onOpenLaterPicker: (payload: LaterPickerPayload) => void;
	onOpenLabelPicker: (payload: LaterPickerPayload) => void;
	onOpenThread: (payload: ThreadOpenPayload) => void;
	onSetStarred: (payload: SetStarredPayload) => void;
	onCreateBundle: (threadIds: string[]) => void;
	onEditBundle: (bundleId: string, threadIds: string[], mergeBundleIds: string[]) => void;
	onArchiveBundle: (bundleId: string) => void;
	onOpenLaterPickerForBundle: (payload: BundleLaterPickerPayload) => void;
	onOpenLabelPickerForBundle: (payload: BundleLaterPickerPayload) => void;
	onUngroup: (bundleId: string) => void;
	onDebugGrouping: (item: ThreadRowItem) => void;
}

function ThreadListApp({ groups, labels, pendingStarThreadIds, removingThreadIds, removingBundleIds, onAddSenderRule, onArchive, onDelete, onMarkSpam, onNoReplyNeeded, onOpenLaterPicker, onOpenLabelPicker, onOpenThread, onSetStarred, onCreateBundle, onEditBundle, onArchiveBundle, onOpenLaterPickerForBundle, onOpenLabelPickerForBundle, onUngroup, onDebugGrouping }: ThreadListAppProps) {
	const [selectionMode, setSelectionMode] = useState(false);
	const [selectedThreadIds, setSelectedThreadIds] = useState<Set<string>>(new Set());
	const [selectedMergeBundleIds, setSelectedMergeBundleIds] = useState<Set<string>>(new Set());
	const [expandedBundleIds, setExpandedBundleIds] = useState<Set<string>>(new Set());
	const [editingBundleId, setEditingBundleId] = useState<string | null>(null);
	const [viewMode, setViewMode] = useState<'classic' | 'quick-deal'>('classic');
	const stickyHeaderRef = useRef<HTMLDivElement>(null);

	if (!groups || groups.length === 0) {
		return null;
	}

	// Build a set of all bundled thread IDs across all groups (for selection mode filtering)
	const bundledThreadIds = new Set<string>();
	for (const group of groups) {
		for (const item of group.items) {
			if (item.type === 'bundle') {
				for (const tid of item.threadIds) {
					bundledThreadIds.add(tid);
				}
			}
		}
	}

	function handleToggleSelect(threadId: string) {
		const next = new Set(selectedThreadIds);
		if (next.has(threadId)) {
			next.delete(threadId);
		} else {
			next.add(threadId);
		}
		setSelectedThreadIds(next);
	}

	function handleBundle() {
		const threadIds = Array.from(selectedThreadIds);
		const mergeBundleIds = Array.from(selectedMergeBundleIds);
		setSelectionMode(false);
		setSelectedThreadIds(new Set());
		setSelectedMergeBundleIds(new Set());
		setEditingBundleId(null);
		if (editingBundleId) {
			onEditBundle(editingBundleId, threadIds, mergeBundleIds);
		} else {
			onCreateBundle(threadIds);
		}
	}

	function handleEditBundle(bundle: BundleSummaryDto) {
		setExpandedBundleIds((prev) => new Set([...prev, bundle.bundleId]));
		setSelectedThreadIds(new Set(bundle.threadIds));
		setEditingBundleId(bundle.bundleId);
		setSelectionMode(true);
	}

	function handleToggleSelectBundle(bundle: BundleSummaryDto) {
		const nextMerge = new Set(selectedMergeBundleIds);
		const nextThreads = new Set(selectedThreadIds);
		if (nextMerge.has(bundle.bundleId)) {
			nextMerge.delete(bundle.bundleId);
			for (const tid of bundle.threadIds) {
				nextThreads.delete(tid);
			}
		} else {
			nextMerge.add(bundle.bundleId);
			for (const tid of bundle.threadIds) {
				nextThreads.add(tid);
			}
		}
		setSelectedMergeBundleIds(nextMerge);
		setSelectedThreadIds(nextThreads);
	}

	function handleCancelSelection() {
		setSelectionMode(false);
		setSelectedThreadIds(new Set());
		setSelectedMergeBundleIds(new Set());
		setEditingBundleId(null);
	}

	function handleToggleExpand(bundleId: string) {
		const next = new Set(expandedBundleIds);
		if (next.has(bundleId)) {
			next.delete(bundleId);
		} else {
			next.add(bundleId);
		}
		setExpandedBundleIds(next);
	}

	function handleSelectGroup(groupIdx: number) {
		const groupEl = document.getElementById(groupElementId(groupIdx));
		if (!groupEl) {
			return;
		}
		const stickyHeaderHeight = stickyHeaderRef.current?.offsetHeight ?? 0;
		window.scrollTo({
			top: groupEl.getBoundingClientRect().top + window.scrollY - stickyHeaderHeight,
			behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
		});
	}

	const groupNavEntries: readonly GroupNavEntry[] = viewMode === 'classic' ? groups.map(function(group) {
		return { label: group.label || '', stats: formatGroupReadTimeStats(group.items) };
	}) : [];

	/**
	 * @param inAwaitingReplyGroup whether the row is shown in "Awaiting reply",
	 *   so its raised threads offer "No reply needed". Quick Deal has no groups,
	 *   so there every raised thread offers it.
	 */
	function renderItemRow(item: ThreadRowItem, inAwaitingReplyGroup: boolean): React.ReactElement {
		if (item.type === 'bundle') {
			const bundle = item as BundleSummaryDto;
			const isExpanded = expandedBundleIds.has(bundle.bundleId);
			return (
				<BundleRow
					key={bundle.bundleId}
					bundle={bundle}
					isExpanded={isExpanded}
					isRemoving={removingBundleIds.has(bundle.bundleId)}
					showCheckbox={selectionMode && editingBundleId !== null && editingBundleId !== bundle.bundleId}
					isSelected={selectedMergeBundleIds.has(bundle.bundleId)}
					onAddSenderRule={onAddSenderRule}
					onArchive={onArchiveBundle}
					onEdit={handleEditBundle}
					onOpenLaterPicker={onOpenLaterPickerForBundle}
					onOpenLabelPicker={onOpenLabelPickerForBundle}
					onUngroup={onUngroup}
					onToggleExpand={handleToggleExpand}
					onToggleSelectBundle={handleToggleSelectBundle}
					onDebugGrouping={onDebugGrouping}
				>
					{isExpanded ? bundle.memberThreads.map(function(thread) {
						const isEditingThisBundle = selectionMode && editingBundleId === bundle.bundleId;
						return (
							<ThreadRow
								key={thread.threadId}
								thread={thread}
								labels={labels}
								starPending={pendingStarThreadIds.has(thread.threadId)}
								isRemoving={removingThreadIds.has(thread.threadId)}
								showNoReplyNeeded={inAwaitingReplyGroup && thread.awaitingReply}
								showCheckbox={isEditingThisBundle}
								isSelected={selectedThreadIds.has(thread.threadId)}
								onAddSenderRule={onAddSenderRule}
								onArchive={onArchive}
								onDelete={onDelete}
								onMarkSpam={onMarkSpam}
								onNoReplyNeeded={onNoReplyNeeded}
								onOpenLaterPicker={onOpenLaterPicker}
								onOpenLabelPicker={onOpenLabelPicker}
								onOpenThread={onOpenThread}
								onSetStarred={onSetStarred}
								onToggleSelect={handleToggleSelect}
								onDebugGrouping={onDebugGrouping}
							/>
						);
					}) : null}
				</BundleRow>
			);
		}
		const thread = item as ThreadSummaryDto;
		const isBundled = bundledThreadIds.has(thread.threadId);
		return (
			<ThreadRow
				key={thread.threadId}
				thread={thread}
				labels={labels}
				starPending={pendingStarThreadIds.has(thread.threadId)}
				isRemoving={removingThreadIds.has(thread.threadId)}
				showNoReplyNeeded={inAwaitingReplyGroup && thread.awaitingReply}
				showCheckbox={selectionMode && !isBundled}
				isSelected={selectedThreadIds.has(thread.threadId)}
				onAddSenderRule={onAddSenderRule}
				onArchive={onArchive}
				onDelete={onDelete}
				onMarkSpam={onMarkSpam}
				onNoReplyNeeded={onNoReplyNeeded}
				onOpenLaterPicker={onOpenLaterPicker}
				onOpenLabelPicker={onOpenLabelPicker}
				onOpenThread={onOpenThread}
				onSetStarred={onSetStarred}
				onToggleSelect={handleToggleSelect}
				onDebugGrouping={onDebugGrouping}
			/>
		);
	}

	return (
		<div className="thread-list-layout">
			{viewMode === 'classic' ? <GroupNav groups={groupNavEntries} onSelectGroup={handleSelectGroup} /> : null}
			<div className="thread-list-main">
				<div ref={stickyHeaderRef} style={{position: 'sticky', top: 0, zIndex: 10, background: '#fff'}}>
					<div className="thread-list-header" style={{display: 'flex', justifyContent: 'space-between', padding: '4px 8px'}}>
						<button
							className={'btn btn-sm ' + (viewMode === 'quick-deal' ? 'btn-primary' : 'btn-outline-secondary')}
							title="Show all emails sorted by recent read time, with 'When I have time' emails at the bottom"
							onClick={() => setViewMode(viewMode === 'quick-deal' ? 'classic' : 'quick-deal')}
						>
							<span className="bi bi-lightning-fill"></span>{' '}
							{viewMode === 'quick-deal' ? 'Classic View' : 'Quick Deal'}
						</button>
						{!selectionMode ? (
							<button
								className="btn btn-sm btn-outline-secondary"
								title="Select threads to bundle"
								onClick={() => setSelectionMode(true)}
							>
								<span className="bi bi-check2-square"></span> Select
							</button>
						) : null}
					</div>
					{selectionMode ? (
						<SelectionBar
							selectedCount={selectedThreadIds.size}
							editingBundleId={editingBundleId}
							onBundle={handleBundle}
							onCancel={handleCancelSelection}
						/>
					) : null}
				</div>
				{viewMode === 'quick-deal' ? (function() {
					// An item in several groups is listed once.
					const allItems = uniqBy(groups.flatMap(function(g) { return g.items; }), itemKey);
					return quickDealOrder(allItems).map(function(item) { return renderItemRow(item, true); });
				})() : groups.map(function(group, groupIdx) {
					return (
						<React.Fragment key={groupIdx}>
							<div className="group" id={groupElementId(groupIdx)}>
								{groupNavEntries[groupIdx].label}
								<span style={{marginLeft: '8px', fontWeight: 'normal', fontSize: '0.85em', color: '#666'}}>
									{groupNavEntries[groupIdx].stats}
								</span>
							</div>
							{group.items.map(function(item) { return renderItemRow(item, group.label === AWAITING_REPLY_GROUP); })}
						</React.Fragment>
					);
				})}
			</div>
		</div>
	);
}

const REMOVE_ANIMATION_MS = 400;

interface MountThreadListIslandDeps {
	container: Element;
	onAddSenderRule: (senderEmail: string) => void;
	onArchive: (threadId: string) => void;
	onDelete: (threadId: string) => void;
	onMarkSpam: (threadId: string) => void;
	onNoReplyNeeded: (payload: NoReplyNeededPayload) => void;
	onOpenLaterPicker: (payload: LaterPickerPayload) => void;
	onOpenLabelPicker: (payload: LaterPickerPayload) => void;
	onOpenThread: (payload: ThreadOpenPayload) => void;
	onSetStarred: (payload: SetStarredPayload) => void;
	onCreateBundle: (threadIds: string[]) => void;
	onEditBundle: (bundleId: string, threadIds: string[], mergeBundleIds: string[]) => void;
	onArchiveBundle: (bundleId: string) => void;
	onOpenLaterPickerForBundle: (payload: BundleLaterPickerPayload) => void;
	onOpenLabelPickerForBundle: (payload: BundleLaterPickerPayload) => void;
	onUngroup: (bundleId: string) => void;
	onDebugGrouping: (item: ThreadRowItem) => void;
}

export function mountThreadListIsland({ container, onAddSenderRule, onArchive, onDelete, onMarkSpam, onNoReplyNeeded, onOpenLaterPicker, onOpenLabelPicker, onOpenThread, onSetStarred, onCreateBundle, onEditBundle, onArchiveBundle, onOpenLaterPickerForBundle, onOpenLabelPickerForBundle, onUngroup, onDebugGrouping }: MountThreadListIslandDeps) {
	const root = createRoot(container);
	let latestGroups: readonly ThreadGroupDto[] = [];
	/** Rows that left the latest groups and are still animating out, by animatingRowKey. */
	let animatingRows: ReadonlyMap<string, AnimatingRow> = new Map();
	let nextAnimationToken = 0;
	let latestPendingStarThreadIds: ReadonlySet<string> = new Set();
	let labels: LabelInfo[] = [];

	function render() {
		root.render(
			<ThreadListApp
				groups={groupsWithAnimatingRows(latestGroups, animatingRows)}
				labels={labels}
				pendingStarThreadIds={latestPendingStarThreadIds}
				removingThreadIds={animatingIds('thread')}
				removingBundleIds={animatingIds('bundle')}
				onAddSenderRule={onAddSenderRule}
				onArchive={onArchive}
				onDelete={onDelete}
				onMarkSpam={onMarkSpam}
				onNoReplyNeeded={onNoReplyNeeded}
				onOpenLaterPicker={onOpenLaterPicker}
				onOpenLabelPicker={onOpenLabelPicker}
				onOpenThread={onOpenThread}
				onSetStarred={onSetStarred}
				onCreateBundle={onCreateBundle}
				onEditBundle={onEditBundle}
				onArchiveBundle={onArchiveBundle}
				onOpenLaterPickerForBundle={onOpenLaterPickerForBundle}
				onOpenLabelPickerForBundle={onOpenLabelPickerForBundle}
				onUngroup={onUngroup}
				onDebugGrouping={onDebugGrouping}
			/>
		);
	}

	function animatingIds(type: 'thread' | 'bundle'): Set<string> {
		return new Set([...animatingRows.values()].flatMap(function(row) {
			return row.item.type === 'bundle'
				? (type === 'bundle' ? [row.item.bundleId] : [])
				: (type === 'thread' ? [row.item.threadId] : []);
		}));
	}

	render();

	return {
		/**
		 * Replaces the list contents. With animateRemovals, rows that were on screen and whose
		 * threads are no longer listed play the removal animation before they are dropped;
		 * without it they just go. Rows already animating finish. Rows that come back just
		 * show, and rows pushed out of their group by others just go.
		 */
		setView: function({ groups: newGroups, listedThreadIds }: ThreadListView, newPendingStarThreadIds: ReadonlySet<string>, animateRemovals: boolean) {
			const displayedBefore = groupsWithAnimatingRows(latestGroups, animatingRows);
			const stillGone = new Map(goneItems(displayedBefore, newGroups, listedThreadIds).map(function(row) {
				return [animatingRowKey(row), row];
			}));
			// Rows already animating keep their animation; rows that came back stop animating.
			const kept = [...animatingRows].filter(function([key]) { return stillGone.has(key); });
			const started = [...stillGone]
				.filter(function([key]) { return animateRemovals && !animatingRows.has(key); })
				.map(function([key, row]): [string, AnimatingRow] {
					nextAnimationToken += 1;
					return [key, { ...row, token: nextAnimationToken }];
				});
			latestGroups = newGroups;
			latestPendingStarThreadIds = newPendingStarThreadIds;
			animatingRows = new Map([...kept, ...started]);
			render();
			started.forEach(function([key, row]) {
				setTimeout(function() {
					// Only clear the animation this timer started.
					if (animatingRows.get(key)?.token !== row.token) {
						return;
					}
					animatingRows = new Map([...animatingRows].filter(function([k]) { return k !== key; }));
					render();
				}, REMOVE_ANIMATION_MS);
			});
		},
		setLabels: function(newLabels: LabelInfo[]) {
			labels = newLabels;
			render();
		},
		unmount: function() {
			root.unmount();
		},
	};
}
