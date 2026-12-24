import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { build, context } from 'esbuild';

import { assetManifest, offlineFiles } from './build_outputs.mjs';

const args = new Set(process.argv.slice(2));
const isWatchMode = args.has('--watch');
const projectRoot = process.cwd();
const outdir = path.join(projectRoot, 'public', 'assets');
const manifestPath = path.join(outdir, 'manifest.json');
const offlineFilesPath = path.join(outdir, 'offline_files.json');

function createManifestPlugin() {
	return {
		name: 'manifest-writer',
		setup(buildContext) {
			buildContext.onEnd(async (result) => {
				if (result.errors.length > 0 || !result.metafile) {
					return;
				}
				const { outputs } = result.metafile;
				await mkdir(outdir, { recursive: true });
				await writeFile(manifestPath, `${JSON.stringify(assetManifest(outputs), null, 2)}\n`);
				await writeFile(offlineFilesPath, `${JSON.stringify(offlineFiles(outputs), null, 2)}\n`);
			});
		},
	};
}

const buildOptions = {
	bundle: true,
	define: {
		'process.env.NODE_ENV': JSON.stringify(isWatchMode ? 'development' : 'production'),
	},
	entryNames: '[name]-[hash]',
	entryPoints: {
		'main': path.join(projectRoot, 'src', 'frontend', 'main.ts'),
		'styles': path.join(projectRoot, 'src', 'frontend', 'styles.css'),
		'service_worker': path.join(projectRoot, 'src', 'frontend', 'service_worker.ts'),
	},
	format: 'iife',
	loader: {
		'.woff': 'file',
		'.woff2': 'file',
	},
	logLevel: 'info',
	metafile: true,
	minify: !isWatchMode,
	outdir,
	plugins: [createManifestPlugin()],
};

await mkdir(outdir, { recursive: true });

if (isWatchMode) {
	const buildContext = await context(buildOptions);
	await buildContext.watch();
	console.log('Watching frontend assets...');
} else {
	await build(buildOptions);
}
