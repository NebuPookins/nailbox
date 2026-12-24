import crypto from 'node:crypto';
import util from 'util';

import type {Application, Request, Response} from 'express';

import {
	GOOGLE_SCOPE,
	clearGoogleTokens,
	exchangeCodeForTokens,
	getAuthorizationUrl,
	getGoogleAuthStatus,
	getGoogleOAuthConfig,
	gmailApiRequest,
	isGoogleOAuthConfigured,
} from '../../../services/google_oauth.mjs';
import {getSetupViewModel} from './setup_routes.js';
import {renderSetupPage} from '../views/setup_page.js';

function setCookie(res: Response, name: string, value: string, options: {
	path?: string;
	sameSite?: string;
	httpOnly?: boolean;
	maxAgeSeconds?: number;
	secure?: boolean;
} = {}): void {
	const parts = [`${name}=${encodeURIComponent(value)}`];
	parts.push(`Path=${options.path || '/'}`);
	parts.push(`SameSite=${options.sameSite || 'Lax'}`);
	if (options.httpOnly !== false) {
		parts.push('HttpOnly');
	}
	if (options.maxAgeSeconds !== undefined) {
		parts.push(`Max-Age=${options.maxAgeSeconds}`);
	}
	if (options.secure) {
		parts.push('Secure');
	}
	res.append('Set-Cookie', parts.join('; '));
}

function clearCookie(res: Response, name: string, options: {
	path?: string;
	sameSite?: string;
	httpOnly?: boolean;
	maxAgeSeconds?: number;
	secure?: boolean;
} = {}): void {
	setCookie(res, name, '', Object.assign({}, options, {maxAgeSeconds: 0}));
}

function parseCookies(req: Request): Record<string, string> {
	const rawCookieHeader = req.headers.cookie;
	if (typeof rawCookieHeader !== 'string' || rawCookieHeader.length === 0) {
		return {};
	}
	return rawCookieHeader.split(';').reduce<Record<string, string>>((cookies, chunk) => {
		const trimmedChunk = chunk.trim();
		const equalsIndex = trimmedChunk.indexOf('=');
		if (equalsIndex === -1) {
			return cookies;
		}
		const key = trimmedChunk.substring(0, equalsIndex);
		const value = trimmedChunk.substring(equalsIndex + 1);
		cookies[key] = decodeURIComponent(value);
		return cookies;
	}, {});
}

export default function registerAuthRoutes(app: Application, dependencies: any): void {
	const {config, logger, saveConfig} = dependencies;

	function sendSetupError(req: Request, res: Response, status: number, text: string): void {
		res.status(status).send(renderSetupPage(getSetupViewModel(config, req, {kind: 'error', text})));
	}

	/** The state says whether consent was forced, so that the callback forces it only once. */
	function redirectToGoogle(req: Request, res: Response, prompt: 'consent' | undefined): void {
		const state = `${prompt ?? 'plain'}.${crypto.randomBytes(24).toString('hex')}`;
		setCookie(res, 'google_oauth_state', state, {
			path: '/auth/google/callback',
			maxAgeSeconds: 10 * 60,
			secure: req.secure,
		});
		res.redirect(getAuthorizationUrl(config, state, prompt));
	}

	app.get('/auth/google/start', function(req: Request, res: Response) {
		if (!isGoogleOAuthConfigured(config)) {
			res.redirect('/setup');
			return;
		}
		redirectToGoogle(req, res, getGoogleAuthStatus(config).connected ? undefined : 'consent');
	});

	app.get('/auth/google/callback', async function(req: Request, res: Response) {
		const cookies = parseCookies(req);
		clearCookie(res, 'google_oauth_state', {path: '/auth/google/callback', secure: req.secure});
		const state = req.query.state;
		if (typeof state !== 'string' || !state || state !== cookies.google_oauth_state) {
			sendSetupError(req, res, 400, 'Google OAuth state validation failed. Please try connecting again.');
			return;
		}
		if (req.query.error) {
			sendSetupError(req, res, 400, `Google authorization failed: ${req.query.error}`);
			return;
		}
		try {
			const code = req.query.code;
			if (typeof code !== 'string') {
				sendSetupError(req, res, 400, 'Missing or invalid authorization code.');
				return;
			}
			const tokenResponse = await exchangeCodeForTokens(config, code);
			const accessToken = tokenResponse.access_token;
			const accessTokenExpiresAt = new Date(Date.now() + ((tokenResponse.expires_in || 3600) * 1000)).toISOString();
			// With the new token alone: the stored sign-in is untouched until it is known whose this is.
			const profile = await gmailApiRequest({...config, googleOAuth: {accessToken, accessTokenExpiresAt}}, {path: '/profile'});
			const {emailAddress} = profile.data as {emailAddress?: string};
			if (!emailAddress) {
				throw new Error('The Gmail profile has no email address.');
			}
			const previous = getGoogleOAuthConfig(config);
			// Another account's refresh token must never be kept under this address.
			const refreshToken = tokenResponse.refresh_token
				|| (previous.connectedEmailAddress === emailAddress ? previous.refreshToken : undefined);
			if (!refreshToken) {
				if (state.startsWith('consent.')) {
					logger.error('Google returned no refresh token although consent was asked for.');
					sendSetupError(req, res, 500, "Google didn't return a refresh token. Remove Nailbox's access in your Google account, then connect again.");
					return;
				}
				logger.info('Google returned no refresh token for an account with none stored, so asking for consent.');
				redirectToGoogle(req, res, 'consent');
				return;
			}
			// Replaced whole, so that a token refresh under way writes to the old sign-in, not this one.
			config.googleOAuth = {
				...previous,
				accessToken,
				accessTokenExpiresAt,
				refreshToken,
				scope: tokenResponse.scope || GOOGLE_SCOPE,
				connectedEmailAddress: emailAddress,
			};
			try {
				await saveConfig();
			} catch (error) {
				config.googleOAuth = previous;
				throw error;
			}
			res.redirect('/?googleAuth=success');
		} catch (error) {
			logger.error(util.format('Failed during Google OAuth callback: %s', util.inspect(error)));
			sendSetupError(req, res, 500, 'Failed to complete Google OAuth setup. Verify client ID, client secret, and redirect URI.');
		}
	});

	app.post('/auth/google/disconnect', async function(req: Request, res: Response) {
		clearGoogleTokens(config);
		try {
			await saveConfig();
			if ((req.get('accept') || '').indexOf('text/html') !== -1) {
				res.redirect('/setup');
				return;
			}
			res.sendStatus(204);
		} catch (error) {
			logger.error(util.format('Failed to clear Google OAuth config: %s', util.inspect(error)));
			res.sendStatus(500);
		}
	});
}

export {
	clearCookie,
	parseCookies,
	setCookie,
};
