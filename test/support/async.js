/** Lets everything that is already due happen. */
export const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Keeps the test's expected logging out of its output. Returns the mocks of info, warn and error. */
export const quiet = (t) => ['info', 'warn', 'error'].map((level) => t.mock.method(console, level, () => {}));
