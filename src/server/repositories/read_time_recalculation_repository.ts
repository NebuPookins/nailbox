import util from 'node:util';

import {createLogger} from '../../../helpers/logger.js';

import fileio from '../../../helpers/fileio.js';

const logger = createLogger({filename: 'src/server/repositories/read_time_recalculation_repository.ts', level: 'info'});

const READ_TIME_RECALCULATION_PATH = 'data/readTimeRecalculation.json';

/**
 * Records one version for the whole cache. After rolling back to a release
 * that counted differently, delete the file, so that the threads cached
 * meanwhile are recalculated too.
 */
export interface ReadTimeRecalculationRepository {
	/** The version of the last completed recalculation; undefined if none is recorded. */
	load(): Promise<number | undefined>;
	save(version: number): Promise<void>;
}

export function createReadTimeRecalculationRepository(dependencies: {
	fileioImpl?: typeof fileio;
	filePath?: string;
} = {}): ReadTimeRecalculationRepository {
	const {
		fileioImpl = fileio,
		filePath = READ_TIME_RECALCULATION_PATH,
	} = dependencies;

	async function load(): Promise<number | undefined> {
		try {
			const json = await fileioImpl.readJsonFromOptionalFile(filePath);
			return typeof json === 'object' && json !== null && 'version' in json && typeof json.version === 'number'
				? json.version
				: undefined;
		} catch (error) {
			// A garbled marker only costs another pass, whose save replaces it.
			if (error instanceof SyntaxError) {
				logger.warn(`Ignoring unreadable marker ${filePath}: ${util.inspect(error)}`);
				return undefined;
			}
			throw error;
		}
	}

	async function save(version: number): Promise<void> {
		await fileioImpl.saveJsonToFile({version}, filePath);
	}

	return {load, save};
}
