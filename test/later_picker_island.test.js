import test from 'node:test';
import assert from 'node:assert/strict';

import { buttons, installFakeDom } from './support/fake_dom.js';

const document = installFakeDom();
const { mountLaterPickerIsland } = await import('../src/frontend/later_picker_island.js');
const rendered = () => new Promise((resolve) => setTimeout(resolve, 20));

test('the picker opened again can be used while the last pick is still being sent', async () => {
	const container = document.createElement('div');
	const picker = mountLaterPickerIsland({ container });
	const picked = [];
	/** Never answered. */
	const onHideThread = (threadId) => { picked.push(threadId); return new Promise(() => {}); };
	picker.open({ threadId: 'a', onHideThread });
	await rendered();
	buttons(container)[0].onClick();
	await rendered();

	picker.open({ threadId: 'b', onHideThread });
	await rendered();

	assert.ok(buttons(container).every((button) => !button.disabled && button.text !== 'Working...'));
	buttons(container)[0].onClick();
	assert.deepEqual(picked, ['a', 'b']);
	picker.unmount();
});
