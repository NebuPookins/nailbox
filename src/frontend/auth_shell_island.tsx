import React from 'react';
import { createRoot } from 'react-dom/client';

type AuthStateType = 'idle' | 'unreachable' | 'setup-needed' | 'disconnected' | 'connected-loading' | 'empty' | 'error';

interface AuthState {
	type: AuthStateType;
	message: string | null;
	emailAddress: string | null;
	/** Shown above whatever else, the list included. */
	signInExpired: boolean;
}

interface StatusBannerProps {
	state: AuthState;
}

function SignInExpired() {
	return (
		<div className="alert alert-warning" role="alert">
			Google sign-in has expired. Changes you make are kept on this device, and sent once you sign in again.{' '}
			<a className="alert-link" href="/auth/google/start">Sign in with Google</a>
		</div>
	);
}

function StatusBanner({ state }: StatusBannerProps) {
	if (state.type === 'idle') {
		return null;
	}
	if (state.type === 'unreachable') {
		return (
			<div className="jumbotron">
				<h1>Can&rsquo;t reach Nailbox</h1>
				<p>Check your connection and that Tailscale is on. Your mail loads by itself once Nailbox answers.</p>
			</div>
		);
	}
	if (state.type === 'setup-needed') {
		return (
			<div className="jumbotron">
				<h1>Google OAuth setup required</h1>
				<p>{state.message || 'Configure Google OAuth before Nailbox can talk to Gmail.'}</p>
				<p><a className="btn btn-primary" href="/setup">Open setup</a></p>
			</div>
		);
	}
	if (state.type === 'disconnected') {
		return (
			<div className="jumbotron">
				<h1>Connect Gmail</h1>
				<p>{state.message || 'Gmail is not connected.'}</p>
				<p>
					<a className="btn btn-primary" href="/auth/google/start">Connect Gmail</a>{' '}
					<a className="btn btn-outline-secondary" href="/setup">Review setup</a>
				</p>
			</div>
		);
	}
	if (state.type === 'connected-loading') {
		return (
			<div className="jumbotron">
				<h1>Loading Nailbox</h1>
				<p>Reading cached mail and refreshing Gmail in the background...</p>
			</div>
		);
	}
	if (state.type === 'empty') {
		return (
			<div className="jumbotron">
				<h1>No mail in cache yet</h1>
				<p>Use &ldquo;Sync Gmail&rdquo; to download mail into the local cache.</p>
			</div>
		);
	}
	if (state.type === 'error') {
		return (
			<div className="jumbotron">
				<h1>Failed to load cached mail</h1>
				<p>Check the server logs, then try syncing Gmail again.</p>
			</div>
		);
	}
	return null;
}

interface AuthControlsProps {
	state: AuthState;
	onDisconnect: () => void;
	onRefreshNow: () => void;
}

function AuthControls({ state, onDisconnect, onRefreshNow }: AuthControlsProps) {
	if (state.type === 'setup-needed' || state.type === 'unreachable') {
		return null;
	}
	if (state.type === 'disconnected') {
		return (
			<a className="btn btn-primary btn-sm" href="/auth/google/start">Connect Gmail</a>
		);
	}
	return (
		<span>
			<a className="text-body-secondary" href="/profile" style={{ marginRight: '10px' }}>
				{state.emailAddress || 'Profile'}
			</a>
			<button
				className="btn btn-outline-secondary btn-sm"
				onClick={onRefreshNow}
				type="button"
			>
				Sync Gmail
			</button>
			{' '}
			<button
				className="btn btn-warning btn-sm"
				onClick={onDisconnect}
				type="button"
			>
				Disconnect
			</button>
		</span>
	);
}

interface AuthShellIslandDeps {
	statusContainer: Element;
	authControlsContainer: Element;
	onDisconnect: () => void;
	onRefreshNow: () => void;
}

export function mountAuthShellIsland({ statusContainer, authControlsContainer, onDisconnect, onRefreshNow }: AuthShellIslandDeps) {
	const statusRoot = createRoot(statusContainer);
	const authControlsRoot = createRoot(authControlsContainer);
	const state: AuthState = { type: 'connected-loading', message: null, emailAddress: null, signInExpired: false };

	function renderAll() {
		statusRoot.render(
			<>
				{state.signInExpired && <SignInExpired />}
				<StatusBanner state={state} />
			</>
		);
		authControlsRoot.render(
			<AuthControls
				state={state}
				onDisconnect={onDisconnect}
				onRefreshNow={onRefreshNow}
			/>
		);
	}

	renderAll();

	/** Shows the list, or that there is no mail, whatever was shown before. */
	function setThreadListState(isEmpty: boolean): void {
		state.type = isEmpty ? 'empty' : 'idle';
		renderAll();
	}

	return {
		setSignInExpired(signInExpired: boolean) {
			if (state.signInExpired !== signInExpired) {
				state.signInExpired = signInExpired;
				renderAll();
			}
		},
		setUnreachable() {
			state.type = 'unreachable';
			state.message = null;
			state.emailAddress = null;
			renderAll();
		},
		setSetupNeeded(message?: string | null) {
			state.type = 'setup-needed';
			state.message = message || null;
			state.emailAddress = null;
			renderAll();
		},
		setDisconnected(message?: string | null) {
			state.type = 'disconnected';
			state.message = message || null;
			state.emailAddress = null;
			renderAll();
		},
		setConnectedLoading({ emailAddress }: { emailAddress?: string | null } = {}) {
			state.type = 'connected-loading';
			state.message = null;
			state.emailAddress = emailAddress || null;
			renderAll();
		},
		setThreadListState,
		/** Switches between the idle and empty states; leaves any other state (e.g. an error) alone. */
		showThreadListState(isEmpty: boolean) {
			if (state.type !== 'idle' && state.type !== 'empty') {
				return;
			}
			setThreadListState(isEmpty);
		},
		setError() {
			state.type = 'error';
			renderAll();
		},
	};
}
