import path from 'node:path';

const SERVICE_WORKER_ENTRY = 'service_worker.ts';

function publicPathForOutput(outputPath) {
	return `/public/assets/${path.basename(outputPath)}`;
}

/** Maps each entry point's file name to the public path it was built to. */
export function assetManifest(outputs) {
	return Object.fromEntries(Object.entries(outputs)
		.filter(([, output]) => output.entryPoint)
		.map(([outputPath, output]) => [path.basename(output.entryPoint), publicPathForOutput(outputPath)]));
}

/**
 * The built files the page needs, for the service worker to cache: all of them
 * but the worker itself. Taken from esbuild's metafile, as the output directory
 * also holds earlier builds.
 */
export function offlineFiles(outputs) {
	return Object.entries(outputs)
		.filter(([, output]) => path.basename(output.entryPoint ?? '') !== SERVICE_WORKER_ENTRY)
		.map(([outputPath]) => publicPathForOutput(outputPath));
}
