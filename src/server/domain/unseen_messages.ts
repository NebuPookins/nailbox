/**
 * Which messages of a thread the user hasn't seen, so an action that takes the
 * thread out of sight doesn't bury them.
 */
import {canBeUnseen} from '../../shared/labels.js';

/** A message as Gmail lists it in a format=minimal thread. */
export interface ListedMessage {
	readonly id: string;
	readonly labelIds?: readonly string[];
}

/** The ids of the messages that are news to a user who saw only seenMessageIds. */
export function unseenMessageIds(messages: readonly ListedMessage[], seenMessageIds: readonly string[]): string[] {
	const seen = new Set(seenMessageIds);
	return messages
		.filter((message) => !seen.has(message.id) && canBeUnseen(message))
		.map(({id}) => id);
}
