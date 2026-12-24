/**
 * The `code` in the body of the API's error responses that a client may act on.
 */

/** 409: the thread has a message the user hasn't seen, so it was left alone. */
export const UNSEEN_MESSAGES_CODE = 'UNSEEN_MESSAGES';
/** 409: none of the messages the user had seen can be starred. */
export const NOTHING_TO_STAR_CODE = 'NOTHING_TO_STAR';
/** 404: Gmail no longer has the thread (or message). */
export const GMAIL_NOT_FOUND_CODE = 'GMAIL_NOT_FOUND';
/** 409: the action is meant for another account than the one connected, so nothing was done. */
export const ACCOUNT_MISMATCH_CODE = 'ACCOUNT_MISMATCH';
/** 400: Gmail won't do this, e.g. the label no longer exists. */
export const GMAIL_REJECTED_CODE = 'GMAIL_REJECTED';

/** 401: the Google sign-in expired or was revoked. */
export const GOOGLE_REAUTH_REQUIRED_CODE = 'GOOGLE_REAUTH_REQUIRED';
/** 503: Google OAuth isn't set up on the server. */
export const GOOGLE_AUTH_MISCONFIGURED_CODE = 'GOOGLE_AUTH_MISCONFIGURED';
/** 429: Gmail's rate limit or quota. */
export const GMAIL_RATE_LIMITED_CODE = 'GMAIL_RATE_LIMITED';
/** 503: Gmail couldn't be reached, or failed on its side. */
export const GMAIL_UNAVAILABLE_CODE = 'GMAIL_UNAVAILABLE';

/** The request may succeed if sent again later; the other codes are final. */
export const RETRY_LATER_CODES: readonly string[] = [
	GOOGLE_REAUTH_REQUIRED_CODE,
	GOOGLE_AUTH_MISCONFIGURED_CODE,
	GMAIL_RATE_LIMITED_CODE,
	GMAIL_UNAVAILABLE_CODE,
];
