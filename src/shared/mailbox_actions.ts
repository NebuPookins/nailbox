/**
 * The user's list actions as changes to the mailbox's facts, so the list can
 * show their outcome before the server answers. Each mirrors what the server
 * does for the action, and must be changed along with it.
 *
 * Applying an action twice gives the same result as once, as an action stays
 * applied until a mailbox that surely reflects it arrives, and an earlier one
 * may reflect it already.
 */
import type {FollowUp} from './follow_up.js';
import {membersAfterLeaving} from './bundle_members.js';
import {isInInbox} from './labels.js';
import type {Mailbox, MailboxBundle, MailboxThread, SetHideUntil} from './mailbox.js';

/** A thread as it was when an action was made, so that Undo can put it back. */
export interface CapturedThread {
	readonly thread: MailboxThread;
	readonly hideUntil?: SetHideUntil;
}

/** Where a thread goes when it leaves the inbox. */
export type InboxExit =
	| {readonly kind: 'archive'}
	| {readonly kind: 'trash'}
	| {readonly kind: 'spam'}
	| {readonly kind: 'label'; readonly labelId: string};

export type MailboxAction =
	| {readonly type: 'leave-inbox'; readonly threadIds: readonly string[]; readonly to: InboxExit}
	/** Undoes leave-inbox. removedLabelIds are the labels the server takes off again. */
	| {readonly type: 'restore'; readonly threads: readonly CapturedThread[]; readonly removedLabelIds: readonly string[]}
	/** Hides each thread until its own hide-until, by threadId. */
	| {readonly type: 'hide'; readonly hideUntils: Readonly<Record<string, SetHideUntil>>}
	| {readonly type: 'set-starred'; readonly threadId: string; readonly starred: boolean}
	/** "No reply needed", "Not a real reply" and their Undos. */
	| {readonly type: 'set-follow-up'; readonly captured: CapturedThread; readonly followUp: FollowUp}
	| {readonly type: 'create-bundle'; readonly bundle: MailboxBundle}
	| {readonly type: 'update-bundle'; readonly bundleId: string; readonly threadIds: readonly string[]; readonly mergeBundleIds: readonly string[]}
	| {readonly type: 'delete-bundle'; readonly bundleId: string};

/** The threads among threadIds that the mailbox holds, as they are now. */
export function captureThreads(mailbox: Mailbox, threadIds: readonly string[]): CapturedThread[] {
	const wanted = new Set(threadIds);
	return mailbox.threads.filter((thread) => wanted.has(thread.threadId)).map((thread) => (
		Object.hasOwn(mailbox.hideUntils, thread.threadId)
			? {thread, hideUntil: mailbox.hideUntils[thread.threadId]}
			: {thread}
	));
}

/** The ids of every member of the bundle; none if there is no such bundle. */
export function bundleThreadIds(mailbox: Mailbox, bundleId: string): readonly string[] {
	return mailbox.bundles.find((bundle) => bundle.bundleId === bundleId)?.threadIds ?? [];
}

/**
 * The held threads that are out of the inbox, which Archive all and Label all
 * leave alone. As on the server, one the mailbox doesn't hold counts as in it.
 */
export function threadIdsOutsideInbox(mailbox: Mailbox): ReadonlySet<string> {
	return new Set(mailbox.threads.filter((thread) => !isInInbox(thread)).map((thread) => thread.threadId));
}

function withLabels(labelIds: readonly string[], {added = [], removed = []}: {added?: readonly string[]; removed?: readonly string[]}): string[] {
	const kept = labelIds.filter((labelId) => !removed.includes(labelId));
	return [...kept, ...added.filter((labelId) => !kept.includes(labelId))];
}

function changeThreads(mailbox: Mailbox, threadIds: readonly string[], change: (thread: MailboxThread) => MailboxThread): Mailbox {
	const changed = new Set(threadIds);
	return {...mailbox, threads: mailbox.threads.map((thread) => (changed.has(thread.threadId) ? change(thread) : thread))};
}

/** Like removeThreadFromBundle on the server: a bundle left with fewer than 2 members is dissolved. */
function unbundle(bundles: readonly MailboxBundle[], threadIds: readonly string[]): MailboxBundle[] {
	const leaving = new Set(threadIds);
	return bundles.flatMap((bundle) => {
		if (!bundle.threadIds.some((threadId) => leaving.has(threadId))) {
			return [bundle];
		}
		const remaining = membersAfterLeaving(bundle.threadIds, leaving);
		return remaining === null ? [] : [{...bundle, threadIds: remaining}];
	});
}

/** The labels that leaving the inbox this way adds to and removes from a thread. */
export function labelChangeFor(to: InboxExit): {added?: readonly string[]; removed: readonly string[]} {
	switch (to.kind) {
		case 'archive':
			return {removed: ['INBOX']};
		case 'trash':
			return {added: ['TRASH'], removed: ['INBOX']};
		case 'spam':
			return {added: ['SPAM'], removed: ['INBOX']};
		case 'label':
			return {added: [to.labelId], removed: ['INBOX', 'UNREAD']};
	}
}

function starred(thread: MailboxThread, isStarred: boolean): MailboxThread {
	return {...thread, labelIds: withLabels(thread.labelIds, isStarred ? {added: ['STARRED']} : {removed: ['STARRED']})};
}

function hasLeftInbox(thread: MailboxThread, to: InboxExit): MailboxThread {
	return {...thread, labelIds: withLabels(thread.labelIds, labelChangeFor(to)), followUp: to.kind === 'trash' ? {kind: 'untracked'} : thread.followUp};
}

/** The server only applies the action to the messages it names, so a message the user didn't have leaves its verdict standing. */
function followingUp(thread: MailboxThread, captured: CapturedThread, followUp: FollowUp): MailboxThread {
	return thread.messageIds.every((messageId) => captured.thread.messageIds.includes(messageId)) ? {...thread, followUp} : thread;
}

/**
 * The thread stays in the mailbox: one awaiting a reply is still listed once
 * the reminder raises it. Trashing it ends that (see followUpFactsOf).
 */
function leaveInbox(mailbox: Mailbox, threadIds: readonly string[], to: InboxExit): Mailbox {
	const changed = changeThreads(mailbox, threadIds, (thread) => hasLeftInbox(thread, to));
	return {...changed, bundles: unbundle(mailbox.bundles, threadIds)};
}

/** The server doesn't put a restored thread back in its bundle. */
function restore(mailbox: Mailbox, captured: CapturedThread, removedLabelIds: readonly string[]): Mailbox {
	const {thread, hideUntil} = captured;
	const present = mailbox.threads.find(({threadId}) => threadId === thread.threadId);
	// The captured copy, unless the mailbox has since learnt of a newer message.
	const base = present !== undefined && present.lastUpdated > thread.lastUpdated ? present : thread;
	const restored = {...base, labelIds: withLabels(base.labelIds, {added: ['INBOX'], removed: removedLabelIds})};
	return {
		...mailbox,
		threads: present === undefined
			? [...mailbox.threads, restored]
			: mailbox.threads.map((other) => (other === present ? restored : other)),
		hideUntils: hideUntil === undefined ? mailbox.hideUntils : {...mailbox.hideUntils, [thread.threadId]: hideUntil},
	};
}

function setFollowUp(mailbox: Mailbox, captured: CapturedThread, followUp: FollowUp): Mailbox {
	const {thread, hideUntil} = captured;
	if (mailbox.threads.some(({threadId}) => threadId === thread.threadId)) {
		return changeThreads(mailbox, [thread.threadId], (one) => followingUp(one, captured, followUp));
	}
	// The server drops a thread outside the inbox once nothing is awaited, and
	// fetches it again on Undo. One that was in the inbox left it since, so stays gone.
	if (isInInbox(thread)) {
		return mailbox;
	}
	return {
		...mailbox,
		threads: [...mailbox.threads, {...thread, followUp}],
		hideUntils: hideUntil === undefined ? mailbox.hideUntils : {...mailbox.hideUntils, [thread.threadId]: hideUntil},
	};
}

export function applyAction(mailbox: Mailbox, action: MailboxAction): Mailbox {
	switch (action.type) {
		case 'leave-inbox':
			return leaveInbox(mailbox, action.threadIds, action.to);
		case 'restore':
			return action.threads.reduce((result, captured) => restore(result, captured, action.removedLabelIds), mailbox);
		case 'hide':
			return {...mailbox, hideUntils: {...mailbox.hideUntils, ...action.hideUntils}};
		case 'set-starred':
			return changeThreads(mailbox, [action.threadId], (thread) => starred(thread, action.starred));
		case 'set-follow-up':
			return setFollowUp(mailbox, action.captured, action.followUp);
		case 'create-bundle':
			return mailbox.bundles.some((bundle) => bundle.bundleId === action.bundle.bundleId)
				? mailbox
				: {...mailbox, bundles: [...mailbox.bundles, action.bundle]};
		case 'update-bundle':
			if (!mailbox.bundles.some((bundle) => bundle.bundleId === action.bundleId)) {
				return mailbox;
			}
			return {
				...mailbox,
				bundles: mailbox.bundles
					.map((bundle) => (bundle.bundleId === action.bundleId ? {...bundle, threadIds: action.threadIds} : bundle))
					.filter((bundle) => !action.mergeBundleIds.includes(bundle.bundleId)),
			};
		case 'delete-bundle':
			return {...mailbox, bundles: mailbox.bundles.filter((bundle) => bundle.bundleId !== action.bundleId)};
	}
}

/** An action that changes held threads one by one, so that many can be applied in one pass over them. */
type ThreadwiseAction = Extract<MailboxAction, {type: 'leave-inbox' | 'set-starred' | 'set-follow-up' | 'hide'}>;

function isThreadwise(action: MailboxAction, isHeld: (threadId: string) => boolean): action is ThreadwiseAction {
	switch (action.type) {
		case 'leave-inbox':
		case 'set-starred':
		case 'hide':
			return true;
		case 'set-follow-up':
			// One whose thread is gone adds it back, which changes what is held.
			return isHeld(action.captured.thread.threadId);
		default:
			return false;
	}
}

function applyThreadwise(mailbox: Mailbox, actions: readonly ThreadwiseAction[]): Mailbox {
	const changes = new Map<string, ((thread: MailboxThread) => MailboxThread)[]>();
	const leaving: string[] = [];
	const hideUntils: Record<string, SetHideUntil> = {};
	const changeLater = (threadId: string, change: (thread: MailboxThread) => MailboxThread) => {
		const known = changes.get(threadId);
		if (known === undefined) {
			changes.set(threadId, [change]);
		} else {
			known.push(change);
		}
	};
	for (const action of actions) {
		switch (action.type) {
			case 'leave-inbox':
				action.threadIds.forEach((threadId) => {
					leaving.push(threadId);
					changeLater(threadId, (thread) => hasLeftInbox(thread, action.to));
				});
				break;
			case 'set-starred':
				changeLater(action.threadId, (thread) => starred(thread, action.starred));
				break;
			case 'set-follow-up':
				changeLater(action.captured.thread.threadId, (thread) => followingUp(thread, action.captured, action.followUp));
				break;
			case 'hide':
				Object.assign(hideUntils, action.hideUntils);
				break;
		}
	}
	return {
		...mailbox,
		threads: mailbox.threads.map((thread) => changes.get(thread.threadId)?.reduce((one, change) => change(one), thread) ?? thread),
		hideUntils: {...mailbox.hideUntils, ...hideUntils},
		bundles: unbundle(mailbox.bundles, leaving),
	};
}

/** The same as applying them one after another, but fast with hundreds of them. */
export function applyActions(mailbox: Mailbox, actions: readonly MailboxAction[]): Mailbox {
	let result = mailbox;
	let held: ReadonlySet<string> | null = null;
	let run: ThreadwiseAction[] = [];
	const isHeld = (threadId: string) => (held ??= new Set(result.threads.map((thread) => thread.threadId))).has(threadId);
	const applyRun = () => {
		if (run.length > 0) {
			result = applyThreadwise(result, run);
			run = [];
		}
	};
	for (const action of actions) {
		if (isThreadwise(action, isHeld)) {
			run.push(action);
		} else {
			applyRun();
			result = applyAction(result, action);
			// Restoring and following up can add threads back.
			held = null;
		}
	}
	applyRun();
	return result;
}
