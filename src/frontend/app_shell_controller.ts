import { isUnreachable, type Result, type AppApi } from './api.js';
import { OfflineError } from './connection.js';
import { silentUnlessFailed, type Messenger, type MsgHandle } from './messenger_shim.js';
import type { SavedMail, SavedMailbox } from './saved_mail.js';

/** What is known of the connected Gmail account. */
export type AccountState =
	| {readonly kind: 'unknown'}
	| {readonly kind: 'setup-needed'}
	| {readonly kind: 'disconnected'}
	/** Only what the saved mail says, not the server's answer. */
	| {readonly kind: 'restored'; readonly emailAddress: string}
	| {readonly kind: 'confirmed'; readonly emailAddress: string | null};

export function isConnected(account: AccountState): account is Extract<AccountState, {kind: 'restored' | 'confirmed'}> {
	return account.kind === 'restored' || account.kind === 'confirmed';
}

interface ThreadUpdatesConnection {
	connect(): void;
	disconnect(): void;
	reconnect(): void;
}

/** superseded: a newer answer about the account was applied while waiting for this one. */
type LaunchOutcome = 'setup-needed' | 'disconnected' | 'connected' | 'unreachable' | 'superseded';

/** How much longer the saved mail may take once the server has answered. */
export const RESTORE_GRACE_MS = 500;

type AuthStatusResult = Awaited<ReturnType<AppApi['loadAuthStatus']>>;

export const ERASE_FAILED = "Gmail is disconnected, but the mail saved on this device couldn't be erased. To remove it, clear this site's data in the browser.";
export const OTHER_ACCOUNT_ERASE_FAILED = "Mail saved on this device for another Gmail account may not have been erased. To remove it, clear this site's data in the browser.";

function differsFrom(status: Extract<AuthStatusResult, {ok: true}>['value'], shown: AccountState): boolean {
	if (!status.configured) {
		return shown.kind !== 'setup-needed';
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
	} = options;

	/** Counts the changes to the account, so that answers to older questions are dropped. */
	let revision = 0;
	/** Requests under way whose answers will be applied to the account. */
	let awaited = 0;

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

	async function eraseSavedMail(failureMessage: string): Promise<void> {
		if (!await savedMail.erase()) {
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

	async function bootstrapConnectedApp(announce: (message: string) => MsgHandle) {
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
				const labelsResult = await loadLabels();
				if (!labelsResult.ok) {
					throw labelsResult.error;
				}
			}),
		]);
	}

	async function applyAuthStatus(
		result: AuthStatusResult,
		{ announce, openThreadUpdates }: { announce: (message: string) => MsgHandle; openThreadUpdates: () => void },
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
		if (!status.configured || !status.connected) {
			const kind = status.configured ? 'disconnected' : 'setup-needed';
			changeAccount({ kind });
			threadUpdatesConnection?.disconnect();
			if (kind === 'setup-needed') {
				renderSetupNeededState();
			} else {
				renderDisconnectedState();
			}
			await eraseSavedMail(ERASE_FAILED);
			return { ok: true, value: kind };
		}
		const emailAddress = status.emailAddress ?? null;
		changeAccount({ kind: 'confirmed', emailAddress });
		const appliedAs = revision;
		if (isConnected(shownBefore) && shownBefore.emailAddress && shownBefore.emailAddress !== emailAddress) {
			console.info('Another Gmail account is connected, so the mail saved on this device is erased');
			discardShownMail();
			await eraseSavedMail(OTHER_ACCOUNT_ERASE_FAILED);
		}
		if (appliedAs !== revision) {
			return { ok: true, value: 'superseded' };
		}
		if (emailAddress !== null) {
			claimSavedMail(emailAddress);
		}
		await bootstrapConnectedApp(announce);
		// Unless e.g. disconnected while the mail was loading.
		if (appliedAs === revision) {
			openThreadUpdates();
		}
		return { ok: true, value: 'connected' };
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

	return {
		async initialize() {
			const askedAt = revision;
			const result = await awaiting(async () => {
				// Asked at once, but not looked at until the saved mail is up.
				const status = appApi.loadAuthStatus();
				await restoreBefore(status, askedAt);
				return status;
			});
			return applyUnlessSuperseded(result, askedAt, {
				announce: (message) => messengerGetter().info(message),
				openThreadUpdates: () => threadUpdatesConnection?.connect(),
			});
		},

		async reconnected() {
			const askedAt = revision;
			const result = await awaiting(() => appApi.loadAuthStatus());
			return applyUnlessSuperseded(result, askedAt, {
				announce: () => silentUnlessFailed(messengerGetter()),
				openThreadUpdates: () => threadUpdatesConnection?.reconnect(),
			});
		},

		async checkAccount() {
			const askedAt = revision;
			// Once back online, reconnected() sees to it.
			const wasOffline = isOffline();
			const result = await appApi.loadAuthStatus();
			if (!result.ok || wasOffline || awaited > 0 || revision !== askedAt || !differsFrom(result.value, getAuthStatus())) {
				return;
			}
			console.info('The Gmail account changed while the app was open', { shown: getAuthStatus().kind });
			applyAuthStatus(result, {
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
		},

		async disconnectGmail() {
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
