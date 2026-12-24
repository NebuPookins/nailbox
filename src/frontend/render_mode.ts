import { senderKeyFor, type RenderMode, type SenderRenderModes } from '../server/types/config.js';
import type { PersonDto } from '../shared/types/thread.js';

const DEFAULT_RENDER_MODE: RenderMode = 'original';

/**
 * Identifies whose preference applies to a message: the sender's lower-cased
 * email address, or undefined when the message has no usable sender.
 */
export function senderKeyOf(from: ReadonlyArray<PersonDto | null>): string | undefined {
	const email = from.find((person) => person?.email)?.email;
	return email === undefined ? undefined : senderKeyFor(email);
}

/** The mode a message is shown in: its sender's saved preference, else the default. */
export function renderModeFor(modes: SenderRenderModes, from: ReadonlyArray<PersonDto | null>): RenderMode {
	const key = senderKeyOf(from);
	return (key !== undefined ? modes[key] : undefined) ?? DEFAULT_RENDER_MODE;
}

/** The modes picked by the user: per sender, and per message where that wasn't possible. */
export interface RenderModeChoices {
	/** null until first loaded. */
	readonly senderModes: SenderRenderModes | null;
	readonly messageModes: Readonly<Record<string, RenderMode>>;
}

export interface SenderModePick {
	readonly senderKey: string;
	readonly mode: RenderMode;
}

/**
 * The choices after picking a mode for a message. It is the sender's mode unless
 * that can't be saved (offline, or no sender), when it is only this message's.
 * toSave is what the server is to be told.
 */
export function pickRenderMode(
	{senderModes, messageModes}: RenderModeChoices,
	shown: ReadonlyArray<{readonly messageId: string; readonly from: ReadonlyArray<PersonDto | null>}>,
	message: {readonly messageId: string; readonly from: ReadonlyArray<PersonDto | null>},
	mode: RenderMode,
	isOffline: boolean,
): RenderModeChoices & {readonly toSave: SenderModePick | null} {
	const senderKey = senderKeyOf(message.from);
	if (senderKey === undefined || isOffline) {
		return {senderModes, messageModes: {...messageModes, [message.messageId]: mode}, toSave: null};
	}
	// A message's own mode would hide the sender's.
	const overtaken = new Set(shown.filter(({from}) => senderKeyOf(from) === senderKey).map(({messageId}) => messageId));
	return {
		senderModes: {...senderModes, [senderKey]: mode},
		messageModes: Object.fromEntries(Object.entries(messageModes).filter(([messageId]) => !overtaken.has(messageId))),
		toSave: {senderKey, mode},
	};
}

/** Loaded modes, over which what was picked since they were asked for wins. */
export function withPicks(loaded: SenderRenderModes, picks: readonly SenderModePick[]): SenderRenderModes {
	return {...loaded, ...Object.fromEntries(picks.map(({senderKey, mode}) => [senderKey, mode]))};
}
