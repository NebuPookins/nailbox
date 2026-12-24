/** For tests of the API that don't care whether Nailbox can be reached. */
export const UNMONITORED = { isOffline: () => false, report() {} };
