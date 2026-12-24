import test from 'node:test';
import assert from 'node:assert/strict';

import { createThreadUpdatesSocket } from '../src/frontend/thread_updates_socket.js';

function harness(t) {
	const before = { window: globalThis.window, WebSocket: globalThis.WebSocket };
	globalThis.window = { location: { protocol: 'https:', host: 'nailbox' }, setTimeout: () => 1, clearTimeout() {} };
	globalThis.WebSocket = { CONNECTING: 0, OPEN: 1 };
	t.after(() => Object.assign(globalThis, before));
	const sockets = [];
	const events = [];
	const connection = createThreadUpdatesSocket({
		onThreadsChanged: () => events.push('changed'),
		onClose: () => events.push('closed'),
		reportError: () => events.push('error'),
		webSocketFactory: () => {
			const socket = Object.assign(new EventTarget(), { readyState: 1, close() {} });
			sockets.push(socket);
			return socket;
		},
	});
	return { connection, sockets, events };
}

test('a socket closed by the server is reported, one closed by the client is not', (t) => {
	const { connection, sockets, events } = harness(t);
	connection.connect();
	sockets[0].dispatchEvent(new Event('close'));
	assert.deepEqual(events, ['closed']);

	connection.connect();
	connection.disconnect();
	sockets[1].dispatchEvent(new Event('close'));
	assert.deepEqual(events, ['closed']);
});

test('reconnect replaces an open socket, and the old one is no longer heard', (t) => {
	const { connection, sockets, events } = harness(t);
	connection.connect();

	connection.reconnect();
	sockets[0].dispatchEvent(new Event('error'));
	sockets[0].dispatchEvent(new Event('close'));

	assert.equal(sockets.length, 2);
	assert.deepEqual(events, []);
});
