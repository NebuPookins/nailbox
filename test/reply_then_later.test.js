/**
 * Hiding after the user's own reply keeps a thread hidden when that reply
 * syncs, while a message from someone else that they hadn't seen brings it back.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { HideUntilData } from '../models/hide_until.js';
import { Thread } from '../models/thread.js';
import { summaryFieldsOf } from '../src/server/domain/thread_summary.js';
import { threadListViewOf } from '../src/shared/mailbox.js';
import { bundle, DAY, HOUR, mailbox, thread } from './support/mailbox_fixtures.js';

const MINUTE = 60 * 1000;

function message(id, date, labelIds = ['INBOX']) {
	return {
		id,
		threadId: 'a',
		labelIds,
		internalDate: String(date),
		snippet: 'Hello',
		payload: { headers: [{ name: 'From', value: 'al@example.com' }, { name: 'Subject', value: 'Hi' }], mimeType: 'text/plain', body: { data: '' } },
	};
}

/** The mailbox's facts about a thread holding these messages, as the server reads them. */
function synced(...messages) {
	const { lastUpdated, lastReceived, messageIds, labelIds } = summaryFieldsOf(new Thread({ id: 'a', messages }), 'a');
	return thread('a', { lastUpdated, lastReceived, messageIds, labelIds });
}

async function hiddenRecord(type, seenThrough) {
	const hideUntils = new HideUntilData({});
	hideUntils.save = async () => {};
	await (type === 'timestamp'
		? hideUntils.hideUntilTimestamp('a', Date.now() + DAY, seenThrough)
		: hideUntils.hideUntilIHaveTime('a', seenThrough));
	return hideUntils.get({ threadId: 'a', lastUpdated: 0, lastReceived: null });
}

/** How the thread shows, or 'hidden', alone or as part of a bundle. */
function shownAs(facts, hideUntil, { bundled }) {
	const threads = bundled ? [facts, thread('b', { lastUpdated: Date.now() - DAY })] : [facts];
	const view = threadListViewOf(
		mailbox(threads, { bundles: bundled ? [bundle('g', ['a', 'b'])] : [], hideUntils: { a: hideUntil } }),
		Date.now(),
		10,
	);
	const items = view.groups.flatMap((group) => group.items);
	const members = items.flatMap((item) => (item.type === 'bundle' ? item.memberThreads : [item]));
	return members.find((member) => member.threadId === 'a')?.visibility ?? 'hidden';
}

for (const bundled of [false, true]) {
	for (const [type, stillHidden] of [['timestamp', 'hidden'], ['when-i-have-time', 'when-i-have-time']]) {
		const name = `${bundled ? 'a bundle member' : 'a thread'} hidden until ${type}`;
		const seen = () => message('m1', Date.now() - HOUR);

		test(`${name} stays hidden when my reply syncs after the hide`, async () => {
			const first = seen();
			const hideUntil = await hiddenRecord(type, Number(first.internalDate));
			// Sent before the hide, but not yet synced when the user hid the thread.
			const reply = message('m2', Date.now() - MINUTE, ['SENT']);

			assert.equal(shownAs(synced(first, reply), hideUntil, { bundled }), stillHidden);
		});

		test(`${name} comes back for an unseen message from someone else that had already arrived`, async () => {
			const first = seen();
			const unseen = message('m2', Date.now() - MINUTE);
			const hideUntil = await hiddenRecord(type, Number(first.internalDate));
			const reply = message('m3', Date.now() - MINUTE, ['SENT']);

			assert.equal(shownAs(synced(first, unseen, reply), hideUntil, { bundled }), 'updated');
		});

		test(`${name} comes back for a message arriving after the hide`, async () => {
			const first = seen();
			const hideUntil = await hiddenRecord(type, Number(first.internalDate));

			assert.equal(shownAs(synced(first, message('m2', Date.now() + MINUTE)), hideUntil, { bundled }), 'updated');
		});

		test(`${name} is not brought back by an unseen draft or deleted message from before the hide`, async () => {
			const first = seen();
			const hideUntil = await hiddenRecord(type, Number(first.internalDate));
			const others = [message('m2', Date.now() - MINUTE, ['DRAFT']), message('m3', Date.now() - MINUTE, ['TRASH'])];

			assert.equal(shownAs(synced(first, ...others), hideUntil, { bundled }), stillHidden);
		});
	}
}
