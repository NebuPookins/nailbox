/**
 * A client may send an action hours after it was made, when another Gmail
 * account may be connected. Such a request is refused before anything is done.
 * One that names no account is let through.
 */
import type {NextFunction, Request, Response} from 'express';

import {ACCOUNT_HEADER} from '../../shared/account_header.js';
import {ACCOUNT_MISMATCH_CODE} from '../../shared/api_error_codes.js';

export function createAccountGuard(
	/** An expired sign-in keeps it; null once disconnected. */
	connectedAddress: () => string | null,
	logger: {info(message: string): void},
) {
	return (req: Request, res: Response, next: NextFunction): void => {
		const header = req.get(ACCOUNT_HEADER);
		if (header === undefined) {
			next();
			return;
		}
		let meant: string;
		try {
			meant = decodeURIComponent(header);
		} catch (error) {
			logger.info(`Refusing ${req.method} ${req.path}: its ${ACCOUNT_HEADER} header can't be decoded. ${String(error)}`);
			res.status(400).send({humanErrorMessage: `The ${ACCOUNT_HEADER} header is not URI-encoded.`});
			return;
		}
		if (meant !== connectedAddress()) {
			logger.info(`Refusing ${req.method} ${req.path}: it is meant for another account than the one connected.`);
			res.status(409).send({code: ACCOUNT_MISMATCH_CODE, humanErrorMessage: 'Not done: another Gmail account is connected now.'});
			return;
		}
		next();
	};
}
