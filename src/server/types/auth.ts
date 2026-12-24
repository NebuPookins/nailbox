export interface GoogleOAuthConfig {
	clientId?: string;
	clientSecret?: string;
	redirectUri?: string;
	accessToken?: string;
	accessTokenExpiresAt?: string;
	refreshToken?: string;
	scope?: string;
	connectedEmailAddress?: string;
}

export interface GoogleAuthStatusDto {
	configured: boolean;
	connected: boolean;
	/** Not connected because Google ended the sign-in; emailAddress is still whose it was. */
	signInExpired: boolean;
	emailAddress: string | null;
	scopes: string[];
}

export interface GmailMoveThreadDto {
	labelId: string;
	/** Whether the thread had the label when the user asked for the move. */
	sawLabel?: boolean;
}

/**
 * What a move did that its undo must reverse; the move route responds with
 * it and the undo route takes it back.
 */
export interface GmailMoveThreadResponseDto {
	/** Labels the move added; empty if the thread already had the label. */
	addedLabelIds: string[];
}

export interface GmailSendMessageDto {
	threadId: string;
	raw: string;
}

export interface Rfc2822RequestDto {
	threadId: string;
	body: string;
	inReplyTo: string;
	myEmail: string;
}
