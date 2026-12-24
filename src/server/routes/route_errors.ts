/**
 * How a failed request is answered, so that a client can tell "try again
 * later" from "will never work" (see api_error_codes.ts).
 */
import util from 'util';

import type {Response} from 'express';

import {
	GMAIL_NOT_FOUND_CODE,
	GMAIL_RATE_LIMITED_CODE,
	GMAIL_REJECTED_CODE,
	GMAIL_UNAVAILABLE_CODE,
	GOOGLE_REAUTH_REQUIRED_CODE,
	RETRY_LATER_CODES,
} from '../../shared/api_error_codes.js';

export interface ErrorAnswer {
	readonly status: number;
	readonly code: string;
	readonly humanErrorMessage: string;
}

/** A request that is refused for good; thrown to abandon it part way. */
export class RouteRefusal extends Error {
	readonly answer: ErrorAnswer;

	constructor(answer: ErrorAnswer) {
		super(answer.humanErrorMessage);
		this.name = 'RouteRefusal';
		this.answer = answer;
	}
}

export const GMAIL_NOT_FOUND: ErrorAnswer = {
	status: 404,
	code: GMAIL_NOT_FOUND_CODE,
	humanErrorMessage: 'Gmail no longer has this thread.',
};

const RATE_LIMITED: ErrorAnswer = {
	status: 429,
	code: GMAIL_RATE_LIMITED_CODE,
	humanErrorMessage: 'Gmail is limiting requests. Try again later.',
};

const UNAVAILABLE: ErrorAnswer = {
	status: 503,
	code: GMAIL_UNAVAILABLE_CODE,
	humanErrorMessage: "Gmail couldn't be reached. Try again later.",
};

// Gmail reports most rate limits as 403 with one of these reasons.
const RATE_LIMIT_REASONS: readonly unknown[] = ['rateLimitExceeded', 'userRateLimitExceeded', 'dailyLimitExceeded', 'quotaExceeded'];

function isRateLimit(responseBody: unknown): boolean {
	const errors = (responseBody as {error?: {errors?: unknown}} | null | undefined)?.error?.errors;
	return Array.isArray(errors) && errors.some((one: {reason?: unknown} | null) => RATE_LIMIT_REASONS.includes(one?.reason));
}

/** What fetch throws when the connection fails, before or during the response. */
function isNetworkFailure(error: unknown): boolean {
	return error instanceof TypeError && (error.message === 'fetch failed' || error.message === 'terminated');
}

/** The answer for a failure of a Gmail request; null if the error isn't a known one. */
export function gmailAnswerFor(error: unknown): ErrorAnswer | null {
	if (isNetworkFailure(error)) {
		return UNAVAILABLE;
	}
	const {status, responseBody} = (error ?? {}) as {status?: unknown; responseBody?: unknown};
	if (typeof status !== 'number') {
		return null;
	}
	if (status === 429 || (status === 403 && isRateLimit(responseBody))) {
		return RATE_LIMITED;
	}
	if (status >= 500) {
		return UNAVAILABLE;
	}
	if (status === 404) {
		return GMAIL_NOT_FOUND;
	}
	if (status === 400) {
		const message = (responseBody as {error?: {message?: unknown}} | null | undefined)?.error?.message;
		return {
			status: 400,
			code: GMAIL_REJECTED_CODE,
			humanErrorMessage: typeof message === 'string' ? `Gmail refused: ${message}` : 'Gmail refused the request.',
		};
	}
	return null;
}

/** Whether a Gmail request that failed with this may succeed later. */
export function isRetryable(error: unknown): boolean {
	const {status, code} = (error ?? {}) as {status?: unknown; code?: unknown};
	// An expired sign-in is answered by withGmailApi, not here.
	if (status === 401 || code === GOOGLE_REAUTH_REQUIRED_CODE) {
		return true;
	}
	const answer = gmailAnswerFor(error);
	return answer !== null && RETRY_LATER_CODES.includes(answer.code);
}

/** Logs the error with `context` (what was being done, to what) and answers with it. */
export function sendRouteError(
	res: Response,
	error: unknown,
	logger: {info(message: string): void; error(message: string): void},
	context: string,
): void {
	const {code, message} = (error ?? {}) as {code?: unknown; message?: unknown};
	if (code === 'INVALID_CONTRACT') {
		logger.info(`Rejected: ${context}: ${String(message)}`);
		res.status(400).send({humanErrorMessage: message});
		return;
	}
	const answer = error instanceof RouteRefusal ? error.answer : gmailAnswerFor(error);
	logger.error(`Failed: ${context}: ${util.inspect(error)}`);
	if (answer === null) {
		res.sendStatus(500);
		return;
	}
	const {status, ...body} = answer;
	res.status(status).send(body);
}
