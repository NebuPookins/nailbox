/** A fake Express app, for calling the handlers that are registered on it. */

export function fakeResponse() {
	return {
		statusCode: null,
		body: undefined,
		status(code) { this.statusCode = code; return this; },
		send(body) { this.body = body; return this; },
		sendStatus(code) { this.statusCode = code; return this; },
		type() { return this; },
	};
}

export function fakeRoutes() {
	const routes = [];
	const register = (method) => (path, handler) => routes.push({ method, path: String(path), handler });
	return {
		app: { get: register('GET'), post: register('POST'), put: register('PUT'), delete: register('DELETE') },
		/** Calls the handler of the route whose path, as a string, matches, and returns its response. */
		async call(method, matches, request) {
			const route = routes.find((entry) => entry.method === method && matches(entry.path));
			const res = fakeResponse();
			await route.handler(request, res);
			return res;
		},
	};
}

/** Matches the route for /api/threads/:threadId/<verb>, which is a RegExp. */
export const threadRoute = (verb) => (path) => path.endsWith(`)\\/${verb}$/`);
