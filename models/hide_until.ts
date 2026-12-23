import assert from 'assert';
import util from 'util';

import fileio from '../helpers/fileio.js';
import {hideUntilComparator, hideUntilFromRecord, type HideUntil, type HideUntilRecord, type ThreadKey, type ThreadSortInfo} from '../src/shared/hide_until.js';

const PATH_TO_HIDE_UNTILS = 'data/hideUntils.json';

type HideUntilJsonData = Record<string, HideUntilRecord>;

export class HideUntilData {
	private _jsonData: HideUntilJsonData;

	constructor(jsonData: HideUntilJsonData) {
		assert((typeof jsonData) === 'object', util.inspect(jsonData));
		this._jsonData = jsonData;
	}

	get(thread: ThreadKey): HideUntil {
		assert((typeof thread) === 'object', `Expected thread to be an object but was ${typeof thread}.`);
		assert((typeof thread.threadId) === 'string', `Expected thread.threadId to be a string but was ${typeof thread.threadId}.`);
		assert((typeof thread.lastUpdated) === 'number', `Expected thread.lastUpdated to be a number but was ${typeof thread.lastUpdated}.`);
		return hideUntilFromRecord(this._jsonData[thread.threadId]);
	}

	/**
	 * @param threadId [String]
	 * @param timestamp [Number] Milliseconds since the epoch.
	 * @param seenThrough when the newest message the user had seen arrived, if known.
	 * @return [Promise<void>] lets you know when it has finished saving.
	 */
	hideUntilTimestamp(threadId: string, timestamp: number, seenThrough?: number): Promise<unknown> {
		this._jsonData[threadId] = {
			type: 'timestamp',
			value: timestamp,
			hiddenOn: Date.now(),
			...(seenThrough === undefined ? {} : {seenThrough})
		};
		return this.save();
	}

	/**
	 * @param threadId [String]
	 * @param seenThrough when the newest message the user had seen arrived, if known.
	 * @return [Promise<void>] lets you know when it has finished saving.
	 */
	hideUntilIHaveTime(threadId: string, seenThrough?: number): Promise<unknown> {
		this._jsonData[threadId] = {
			type: 'when-i-have-time',
			hiddenOn: Date.now(),
			...(seenThrough === undefined ? {} : {seenThrough})
		};
		return this.save();
	}

	/**
	 * @return [Promise<void>] lets you know when it has finished saving.
	 */
	save(): Promise<unknown> {
		return fileio.saveJsonToFile(this._jsonData, PATH_TO_HIDE_UNTILS);
	}

	/** Sorts threads by their hide-untils as of `now`; see hideUntilComparator. */
	comparator(now: number): (a: ThreadSortInfo, b: ThreadSortInfo) => number {
		return hideUntilComparator((thread) => this.get(thread), now);
	}
}

/**
 * @return [Promise<HideUntilData>]
 */
export async function load(): Promise<HideUntilData> {
	const fileContents = await fileio.readJsonFromOptionalFile(PATH_TO_HIDE_UNTILS) as HideUntilJsonData;
	return new HideUntilData(fileContents);
}

export default {
	load,
};
