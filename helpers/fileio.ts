import path from 'node:path';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import crypto from 'node:crypto';

import {createLogger} from './logger.js';

import {createKeyedSerializer} from './keyed_serializer.js';

const logger = createLogger({filename: 'helpers/fileio.ts', level: 'info'});

/**
 * Returns a promise of a JSON structure representing the parsed contents of
 * the file at the specified path. Rejects with an ENOENT error if the file
 * does not exist.
 */
export async function readJsonFromFile(filePath: string): Promise<unknown> {
	const fileContents = await readFile(filePath, 'utf8');
	try {
		return JSON.parse(fileContents);
	} catch (error) {
		if (error instanceof SyntaxError) {
			logger.warn(`Failed parsing JSON at ${filePath}: ${error.message}`);
		}
		throw error;
	}
}

/**
 * Returns a promise of a JSON structure representing the parsed contents of
 * the file at the specified path. If the file does not exist, {} is returned.
 */
export async function readJsonFromOptionalFile(filePath: string): Promise<unknown> {
	// Not info: a pass over every cached thread would bury the rest of the log.
	logger.debug(`Reading optional JSON from ${filePath}.`);
	try {
		return await readJsonFromFile(filePath);
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		if (err.code === 'ENOENT') {
			logger.info(`No file found at ${filePath}, using empty json by default.`);
			return {};
		}
		throw error;
	}
}

/**
 * Returns a promise. If the promise resolves successfully, then as a side
 * effect the specified directory exists on the filesystem.
 */
export async function ensureDirectoryExists(dir: string): Promise<string> {
	await mkdir(dir, {recursive: true, mode: 0o0700});
	return dir;
}

const serializeWritesByPath = createKeyedSerializer();

async function writeJsonAtomically(serializedJson: string, filePath: string): Promise<void> {
	const directory = path.dirname(filePath);
	const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
	await ensureDirectoryExists(directory);
	// These files hold OAuth tokens and mail, so only the owner may read them.
	await writeFile(tempPath, serializedJson, {mode: 0o600});
	await rename(tempPath, filePath);
}

/**
 * Returns a promise. If the promise resolves successfully, then as a side
 * effect the data in json was serialized and saved to the provided path.
 *
 * json is serialized immediately, and writes to the same path are applied in
 * call order, so the file always ends up holding the most recently requested
 * contents even when several saves overlap. (Ordering is per process only.)
 */
export async function saveJsonToFile(json: unknown, filePath: string): Promise<void> {
	const serializedJson = JSON.stringify(json);
	return serializeWritesByPath(path.resolve(filePath), () => writeJsonAtomically(serializedJson, filePath)).catch((error) => {
		logger.error(`Failed writing ${filePath}: ${String(error)}`);
		throw error;
	});
}

export async function waitForPendingWrites(): Promise<number> {
	return serializeWritesByPath.drain();
}

export default {
	readJsonFromFile,
	readJsonFromOptionalFile,
	ensureDirectoryExists,
	saveJsonToFile,
	waitForPendingWrites,
};
