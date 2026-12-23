import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import path from 'node:path';

import { build } from 'esbuild';

test('src/shared bundles for the browser without depending on anything outside itself', async () => {
	const entryPoints = (await readdir('src/shared', {recursive: true}))
		.filter((file) => file.endsWith('.ts'))
		.map((file) => path.join('src/shared', file));

	// Rejects if an import, such as a Node built-in, can't be resolved for the browser.
	const {metafile} = await build({
		entryPoints,
		bundle: true,
		platform: 'browser',
		format: 'esm',
		outdir: 'unused',
		write: false,
		metafile: true,
		logLevel: 'silent',
	});

	assert.ok(entryPoints.length > 0);
	assert.deepEqual(Object.keys(metafile.inputs).filter((input) => !input.startsWith('src/shared/')), []);
});
