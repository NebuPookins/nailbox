import { isUnreachable, type Result, type AppApi } from './api.js';
import type { Sender } from './action_queue_state.js';
import { changeCount, droppedChanges } from './display_format.js';
import { OfflineError } from './connection.js';
import type { ActionQueue } from './action_queue.js';
import { silentUnlessFailed, type Messenger, type MsgHandle } from './messenger_shim.js';
import type { SavedMail, SavedMailbox } from './saved_mail.js';

/** What is known of the connected Gmail account. */
export type AccountState =
	| {readonly kind: 'unknown'}
	| {readonly kind: 'setup-needed'}
	| {readonly kind: 'disconnected'}
	/** Only what the saved mail says, not the server's answer. */
	| {readonly kind: 'restored'; readonly emailAddress: string}
	| {readonly kind: 'confirmed'; readonly emailAddress: string | null}
	/** Google ended the sign-in. The mail stays shown, and actions wait for the next one. */
	| {readonly kind: 'expired'; readonly emailAddress: string};

/** Whether the mail of an account is to be shown. */
export function isConnected(account: AccountState): account is Extract<AccountState, {kind: 'restored' | 'confirmed' | 'expired'}> {
	return account.kind === 'restored' || account.kind === 'confirmed' || account.kind === 'expired';
}

/** Whether the server has said whose mail it holds. */
export function isServerAccountKnown(account: AccountState): account is Extract<AccountState, {kind: 'confirmed' | 'expired'}> {
	return account.kind === 'confirmed' || account.kind === 'expired';
}

/** Who actions can be sent as. */
export function senderOf(account: AccountState): Sender {
	return {
		address: isConnected(account) ? account.emailAddress : null,
		status: isServerAccountKnown(account) ? account.kind : 'unconfirmed',
	};
}

interface ThreadUpdatesConnection {
	connect(): void;
	disconnect(): void;
	reconnect(): void;
}

/** superseded: a newer answer about the account was applied while waiting for this one. */
type LaunchOutcome = 'setup-needed' | 'disconnected' | 'connected' | 'expired' | 'unreachable' | 'superseded';

/** How much longer the saved mail may take once the server has answered. */
export const RESTORE_GRACE_MS = 500;
/** How soon the account status is asked for again while the account is in doubt. */
export const ACCOUNT_RECHECK_MS = 5_000;

type AuthStatusResult = Awaited<ReturnType<AppApi['loadAuthStatus']>>;

export const ERASE_FAILED = "Gmail is disconnected, but the mail saved on this device couldn't be erased. To remove it, clear this site's data in the browser.";
export const OTHER_ACCOUNT_ERASE_FAILED = "Mail saved on this device for another Gmail account may not have been erased. To remove it, clear this site's data in the browser.";

export function disconnectWarning(count: number): string {
	const lost = `${changeCount(count)} ${count === 1 ? 'is' : 'are'} waiting to be sent, and will be lost`;
	return `${lost} if you disconnect. Disconnect anyway?`;
}

type AuthStatus = Extract<AuthStatusResult, {ok: true}>['value'];

/** Whose sign-in Google ended; null if that isn't what the status says. */
function expiredAddress(status: AuthStatus): string | null {
	return status.configured && !status.connected && status.signInExpired ? status.emailAddress ?? null : null;
}

function differsFrom(status: AuthStatus, shown: AccountState): boolean {
	if (!status.configured) {
		return shown.kind !== 'setup-needed';
	}
	const expired = expiredAddress(status);
	if (expired !== null) {
		return shown.kind !== 'expired' || shown.emailAddress !== expired;
	}
	if (!status.connected) {
		return shown.kind !== 'disconnected';
	}
	return shown.kind !== 'confirmed' || shown.emailAddress !== (status.emailAddress ?? null);
}

interface AppShellController {
	/** Shows the saved mail, then goes by what the server says. */
	initialize(): Promise<Result<LaunchOutcome>>;
	/** Call when Nailbox can be reached again. */
	reconnected(): Promise<Result<LaunchOutcome>>;
	/**
	 * Asks for the account status, and acts on it if it differs from what is
	 * shown, e.g. after a disconnect elsewhere. Resolves once answered, without
	 * waiting for the mail of a new account to load.
	 */
	checkAccount(): Promise<void>;
	/**
	 * Call when the connection is lost, or the server says it holds another
	 * account: the account shown may no longer be the connected one.
	 */
	doubtAccount(): void;
	/**
	 * Who actions can be sent as: no one is confirmed while in doubt, until an
	 * account status asked for since has been applied.
	 */
	sender(): Sender;
	disconnectGmail(): Promise<{ ok: boolean }>;
	refreshNow(): Promise<{ ok: boolean }>;
}


export function createAppShellController(options: {
	appApi: AppApi;
	getAuthStatus: () => AccountState;
	loadGroupingRules: () => Promise<void>;
	loadLabels: () => Promise<Result<void>>;
	messengerGetter: () => Messenger;
	renderConnectedState: () => void;
	renderDisconnectedState: (message?: string) => void;
	renderSetupNeededState: (message?: string) => void;
	/** For when there is no answer from Nailbox and nothing saved to show. */
	renderUnreachableState: () => void;
	setAuthStatus: (account: AccountState) => void;
	syncThreadsFromGoogle: (messenger: MsgHandle) => Promise<void>;
	threadUpdatesConnection: ThreadUpdatesConnection | undefined;
	updateUiWithThreadsFromServer: (messenger: MsgHandle) => Promise<void>;
	savedMail: Pick<SavedMail, 'readMailbox' | 'erase' | 'claim'>;
	/** Reads what else showing the saved mail takes, and returns what shows it all at once. */
	showRestoredMail: (saved: SavedMailbox) => Promise<() => void>;
	/** Returns what cancels the timer. */
	setTimer: (callback: () => void, delayMs: number) => () => void;
	hasShownMail: () => boolean;
	/** Takes the mail off the screen and out of memory. */
	discardShownMail: () => void;
	isOffline: () => boolean;
	/** The actions waiting to be sent, which are lost with the saved mail. */
	queue: Pick<ActionQueue, 'load' | 'waitingCount' | 'discard'>;
	/** Asks the user; true to go ahead. */
	confirm: (question: string) => boolean;
}): AppShellController {
	const {
		appApi,
		getAuthStatus,
		loadGroupingRules,
		loadLabels,
		messengerGetter,
		renderConnectedState,
		renderDisconnectedState,
		renderSetupNeededState,
		renderUnreachableState,
		setAuthStatus,
		syncThreadsFromGoogle,
		threadUpdatesConnection,
		updateUiWithThreadsFromServer,
		savedMail,
		showRestoredMail,
		hasShownMail,
		discardShownMail,
		isOffline,
		setTimer,
		queue,
		confirm,
	} = options;

	/** Counts the changes to the account, so that answers to older questions are dropped. */
	let revision = 0;
	/** Requests under way whose answers will be applied to the account. */
	let awaited = 0;
	/** Counts the reasons there have been to doubt the account shown. */
	let doubts = 0;
	/** How many of them came before the newest applied status was asked for. */
	let answeredDoubts = 0;
	let cancelRecheck: (() => void) | null = null;

	function isInDoubt(): boolean {
		return answeredDoubts < doubts;
	}

	function changeAccount(account: AccountState): void {
		revision += 1;
		setAuthStatus(account);
	}

	async function awaiting<T>(answer: () => Promise<T>): Promise<T> {
		awaited += 1;
		try {
			return await answer();
		} finally {
			awaited -= 1;
		}
	}

	/** dropCause says why, for telling the user of actions that are lost unasked. */
	async function eraseSavedMail(failureMessage: string, dropCause?: string): Promise<void> {
		const erasing = savedMail.erase();
		const dropped = queue.discard();
		if (dropped > 0 && dropCause !== undefined) {
			console.warn('Dropping actions that were waiting to be sent', { dropped, dropCause });
			messengerGetter().error(droppedChanges(dropCause, dropped));
		}
		if (!await erasing) {
			messengerGetter().error(failureMessage);
		}
	}

	/** Not waited for: what is saved from now on waits its turn behind it. */
	function claimSavedMail(emailAddress: string): void {
		savedMail.claim(emailAddress).then((isOurs) => {
			if (!isOurs) {
				messengerGetter().error(OTHER_ACCOUNT_ERASE_FAILED);
			}
		}).catch((error: unknown) => {
			console.error('Failed to claim the saved mail', error);
			messengerGetter().error(OTHER_ACCOUNT_ERASE_FAILED);
		});
	}

	/** A failure to load in the background, which is no news while offline. */
	function reportLoadFailure(message: string, error: unknown): void {
		console.error(message, error);
		if (!isOffline()) {
			messengerGetter().error(message);
		}
	}

	/** signedIn is false once Google has ended the sign-in, when only what the server holds can be had. */
	async function bootstrapConnectedApp(announce: (message: string) => MsgHandle, signedIn: boolean) {
		renderConnectedState();
		/** Never rejects, so that one failing doesn't stop the others being waited for. */
		async function attempt(failureMessage: string, load: () => Promise<void>): Promise<void> {
			try {
				await load();
			} catch (error) {
				reportLoadFailure(failureMessage, error);
			}
		}
		await Promise.all([
			attempt('Failed to load grouping rules. Continuing with current grouping.', loadGroupingRules),
			attempt('Failed to refresh cached threads.', () => updateUiWithThreadsFromServer(announce('Loading cached threads...'))),
			attempt('Failed to load Gmail labels. Continuing with cached mail.', async () => {
				if (!signedIn) {
					return;
				}
				const labelsResult = await loadLabels();
				if (!labelsResult.ok) {
					throw labelsResult.error;
				}
			}),
		]);
	}

	async function applyAuthStatus(
		result: AuthStatusResult,
		{ announce, openThreadUpdates, askedDoubts }: {
			announce: (message: string) => MsgHandle;
			openThreadUpdates: () => void;
			/** doubts when the status was asked for. */
			askedDoubts: number;
		},
	): Promise<Result<LaunchOutcome>> {
		if (!result.ok) {
			console.error('Failed to load the authentication status', result.error);
			if (isUnreachable(result.error)) {
				if (!hasShownMail()) {
					renderUnreachableState();
				}
				return { ok: true, value: 'unreachable' };
			}
			if (!hasShownMail()) {
				renderSetupNeededState('Failed to load authentication status. Please check your connection and try again.');
			}
			return { ok: false, error: result.error };
		}
		const status = result.value;
		const shownBefore = getAuthStatus();
		const expired = expiredAddress(status);
		if (expired === null && (!status.configured || !status.connected)) {
			const kind = status.configured ? 'disconnected' : 'setup-needed';
			const appliedFrom = revision;
			// So that what is lost can be counted.
			await queue.load();
			if (revision !== appliedFrom) {
				return { ok: true, value: 'superseded' };
			}
			answeredDoubts = Math.max(answeredDoubts, askedDoubts);
			changeAccount({ kind });
			threadUpdatesConnection?.disconnect();
			if (kind === 'setup-needed') {
				renderSetupNeededState();
			} else {
				renderDisconnectedState();
			}
			await eraseSavedMail(ERASE_FAILED, 'Gmail was disconnected');
			return { ok: true, value: kind };
		}
		const emailAddress = expired ?? status.emailAddress ?? null;
		// Before the change, which sets off the sending.
		answeredDoubts = Math.max(answeredDoubts, askedDoubts);
		changeAccount(expired !== null ? { kind: 'expired', emailAddress: expired } : { kind: 'confirmed', emailAddress });
		const appliedAs = revision;
		if (isConnected(shownBefore) && shownBefore.emailAddress && shownBefore.emailAddress !== emailAddress) {
			console.info('Another Gmail account is connected, so the mail saved on this device is erased');
			discardShownMail();
			await eraseSavedMail(OTHER_ACCOUNT_ERASE_FAILED, 'Another Gmail account is connected');
		}
		if (appliedAs !== revision) {
			return { ok: true, value: 'superseded' };
		}
		if (emailAddress !== null) {
			claimSavedMail(emailAddress);
		}
		await bootstrapConnectedApp(announce, expired === null);
		// Unless e.g. disconnected while the mail was loading.
		if (appliedAs === revision) {
			openThreadUpdates();
		}
		return { ok: true, value: expired === null ? 'connected' : 'expired' };
	}

	/** Shows the saved mail, unless given up on or overtaken by an answer from the server. */
	function restoreSavedMail(askedAt: number): { ended: Promise<void>; giveUp: () => void } {
		let isGivenUp = false;
		let isOver = false;
		const ended = savedMail.readMailbox()
			.then(async (saved) => {
				if (saved === null || isGivenUp) {
					return;
				}
				const show = await showRestoredMail(saved);
				if (isGivenUp || revision !== askedAt) {
					console.info('Not showing the saved mail, which was ready too late');
					return;
				}
				setAuthStatus({ kind: 'restored', emailAddress: saved.emailAddress });
				show();
			})
			.catch((error: unknown) => {
				console.error('Failed to show the saved mail', { askedAt }, error);
				messengerGetter().error('Failed to show the mail saved on this device.');
			})
			.finally(() => { isOver = true; });
		return {
			ended,
			giveUp() {
				if (!isOver) {
					console.warn('Giving up on the saved mail, as the server has answered and it is still not ready');
					isGivenUp = true;
				}
			},
		};
	}

	/**
	 * Waits for the saved mail to be shown, but only briefly once the server has
	 * said what the account is. Without that, the saved mail is all there is.
	 */
	async function restoreBefore(status: Promise<AuthStatusResult>, askedAt: number): Promise<void> {
		const restore = restoreSavedMail(askedAt);
		let cancelGrace = (): void => {};
		await Promise.race([
			restore.ended,
			status.then((result) => (result.ok
				? new Promise<void>((resolve) => { cancelGrace = setTimer(resolve, RESTORE_GRACE_MS); })
				: restore.ended)),
		]);
		cancelGrace();
		restore.giveUp();
	}

	async function applyUnlessSuperseded(
		result: AuthStatusResult,
		askedAt: number,
		how: Parameters<typeof applyAuthStatus>[1],
	): Promise<Result<LaunchOutcome>> {
		if (revision !== askedAt) {
			console.info('Not acting on an account status that was asked for before a newer change');
			return { ok: true, value: 'superseded' };
		}
		return applyAuthStatus(result, how);
	}

	/** Offline, reconnected() follows once back, so nothing is asked meanwhile. */
	function recheckWhileInDoubt(): void {
		if (!isInDoubt() || cancelRecheck !== null) {
			return;
		}
		cancelRecheck = setTimer(() => {
			cancelRecheck = null;
			if (!isOffline()) {
				checkAccount().catch((error: unknown) => {
					console.error('Failed to check the account again', { doubts, answeredDoubts }, error);
				});
			}
		}, ACCOUNT_RECHECK_MS);
	}

	async function askAndApplyIfDifferent(): Promise<void> {
		const askedAt = revision;
		const askedDoubts = doubts;
		// Once back online, reconnected() sees to it.
		const wasOffline = isOffline();
		const result = await appApi.loadAuthStatus();
		if (!result.ok || wasOffline || awaited > 0 || revision !== askedAt) {
			return;
		}
		if (!differsFrom(result.value, getAuthStatus())) {
			const wasInDoubt = isInDoubt();
			answeredDoubts = Math.max(answeredDoubts, askedDoubts);
			if (wasInDoubt && !isInDoubt()) {
				// Unchanged, but those waiting for it to be confirmed need to hear.
				setAuthStatus(getAuthStatus());
			}
			return;
		}
		console.info('The Gmail account changed while the app was open', { shown: getAuthStatus().kind });
		applyAuthStatus(result, {
			askedDoubts,
			announce: () => silentUnlessFailed(messengerGetter()),
			openThreadUpdates: () => threadUpdatesConnection?.reconnect(),
		}).then((applied) => {
			if (!applied.ok) {
				console.error('Failed to take in the changed account', applied.error);
				messengerGetter().error(applied.error.message);
			}
		}).catch((error: unknown) => {
			console.error('Failed to take in the changed account', error);
			messengerGetter().error(error instanceof Error ? error.message : String(error));
		});
	}

	async function checkAccount(): Promise<void> {
		try {
			await askAndApplyIfDifferent();
		} finally {
			recheckWhileInDoubt();
		}
	}

	return {
		checkAccount,

		doubtAccount() {
			doubts += 1;
		},

		sender() {
			const sender = senderOf(getAuthStatus());
			return isInDoubt() && sender.status === 'confirmed' ? { ...sender, status: 'unconfirmed' } : sender;
		},

		async initialize() {
			const askedAt = revision;
			const askedDoubts = doubts;
			const result = await awaiting(async () => {
				// Asked at once, but not looked at until the saved mail is up.
				const status = appApi.loadAuthStatus();
				await restoreBefore(status, askedAt);
				return status;
			});
			return applyUnlessSuperseded(result, askedAt, {
				askedDoubts,
				announce: (message) => messengerGetter().info(message),
				openThreadUpdates: () => threadUpdatesConnection?.connect(),
			});
		},

		async reconnected() {
			const askedAt = revision;
			const askedDoubts = doubts;
			try {
				const result = await awaiting(() => appApi.loadAuthStatus());
				return await applyUnlessSuperseded(result, askedAt, {
					askedDoubts,
					announce: () => silentUnlessFailed(messengerGetter()),
					openThreadUpdates: () => threadUpdatesConnection?.reconnect(),
				});
			} finally {
				recheckWhileInDoubt();
			}
		},

		async disconnectGmail() {
			await queue.load();
			const waiting = queue.waitingCount();
			// Offline the disconnect is refused, so nothing would be lost.
			if (waiting > 0 && !isOffline() && !confirm(disconnectWarning(waiting))) {
				return { ok: false };
			}
			const result = await awaiting(() => appApi.disconnectGmail());
			if (!result.ok) {
				console.error('Failed to disconnect Gmail', result.error);
				messengerGetter().error(result.error instanceof OfflineError ? result.error.message : 'Failed to disconnect Gmail: ' + result.error.message);
				return { ok: false };
			}
			changeAccount({ kind: 'disconnected' });
			threadUpdatesConnection?.disconnect();
			renderDisconnectedState('Gmail disconnected.');
			await eraseSavedMail(ERASE_FAILED);
			return { ok: true };
		},

		async refreshNow() {
			if (isOffline()) {
				messengerGetter().error("You're offline, so Gmail wasn't synced.");
				return { ok: false };
			}
			await syncThreadsFromGoogle(messengerGetter().info('Syncing Gmail...'));
			await updateUiWithThreadsFromServer(messengerGetter().info('Refreshing threads from cache...'));
			return { ok: true };
		},
	} satisfies AppShellController;
}
