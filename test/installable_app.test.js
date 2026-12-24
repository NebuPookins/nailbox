import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';

import { assetManifest, offlineFiles } from '../scripts/build_outputs.mjs';
import registerSetupRoutes from '../src/server/routes/setup_routes.js';
import { createFrontendAssetService } from '../src/server/services/frontend_asset_service.js';

async function serve(t, app) {
	const server = http.createServer(app);
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	return `http://127.0.0.1:${server.address().port}`;
}

test('GET /service-worker.js serves the built worker as a script that is always revalidated', async (t) => {
	const directory = await mkdtemp(path.join(tmpdir(), 'nailbox-assets-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const manifestPath = path.join(directory, 'manifest.json');
	await writeFile(manifestPath, JSON.stringify({ 'service_worker.ts': '/public/assets/service_worker-ABC.js' }));
	await writeFile(path.join(directory, 'service_worker-ABC.js'), 'self.built = true;');
	const app = express();
	registerSetupRoutes(app, { config: {}, logger: console, assets: createFrontendAssetService({ manifestPath }) });
	const origin = await serve(t, app);

	const response = await fetch(`${origin}/service-worker.js`);

	assert.equal(response.status, 200);
	assert.match(response.headers.get('content-type'), /^text\/javascript/);
	assert.equal(response.headers.get('cache-control'), 'no-cache');
	assert.equal(await response.text(), 'self.built = true;');
});

test('the web app manifest is served as one, and describes an installable app with its icons', async (t) => {
	const app = express();
	app.use('/public', express.static(new URL('../public', import.meta.url).pathname));
	const origin = await serve(t, app);

	const response = await fetch(`${origin}/public/app.webmanifest`);
	const manifest = await response.json();

	assert.match(response.headers.get('content-type'), /^application\/manifest\+json/);
	assert.equal(manifest.name, 'Nailbox');
	assert.equal(manifest.start_url, '/');
	assert.equal(manifest.display, 'standalone');
	for (const icon of [...manifest.icons.map(({ src }) => src), '/public/apple-touch-icon.png']) {
		assert.equal((await fetch(`${origin}${icon}`)).status, 200, icon);
	}
});

test('the build lists every output of that build except the service worker', () => {
	const outputs = {
		'public/assets/main-A.js': { entryPoint: 'src/frontend/main.ts' },
		'public/assets/styles-B.css': { entryPoint: 'src/frontend/styles.css' },
		'public/assets/icons-C.woff2': {},
		'public/assets/service_worker-D.js': { entryPoint: 'src/frontend/service_worker.ts' },
	};

	assert.deepEqual(offlineFiles(outputs), [
		'/public/assets/main-A.js', '/public/assets/styles-B.css', '/public/assets/icons-C.woff2',
	]);
	assert.equal(assetManifest(outputs)['service_worker.ts'], '/public/assets/service_worker-D.js');
});
