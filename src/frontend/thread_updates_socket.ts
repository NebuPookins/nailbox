export function createThreadUpdatesSocket({
	onThreadsChanged,
	onClose,
	reportError,
	webSocketFactory = (url: string) => new WebSocket(url),
}: {
	onThreadsChanged(): void;
	/** The server ended the connection, or it broke. */
	onClose?(): void;
	reportError?(error: unknown): void;
	webSocketFactory?: (url: string) => WebSocket;
}) {
	let socket: WebSocket | null = null;
	let reconnectDelayMs = 1000;
	let reconnectTimerId: number | null = null;
	let wasManuallyClosed = false;

	function clearReconnectTimer(): void {
		if (reconnectTimerId != null) {
			window.clearTimeout(reconnectTimerId);
			reconnectTimerId = null;
		}
	}

	function scheduleReconnect(): void {
		if (wasManuallyClosed || reconnectTimerId != null) {
			return;
		}
		reconnectTimerId = window.setTimeout(() => {
			reconnectTimerId = null;
			connect();
		}, reconnectDelayMs);
		reconnectDelayMs = Math.min(reconnectDelayMs * 2, 30000);
	}

	function buildUrl(): string {
		const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
		return `${protocol}//${window.location.host}/ws/threads`;
	}

	function connect(): void {
		clearReconnectTimer();
		if (socket && (
			socket.readyState === WebSocket.OPEN ||
			socket.readyState === WebSocket.CONNECTING
		)) {
			return;
		}
		wasManuallyClosed = false;
		const opened = webSocketFactory(buildUrl());
		socket = opened;
		// One that was replaced or disconnected has nothing more to say.
		const isCurrent = () => socket === opened;
		opened.addEventListener('open', () => {
			reconnectDelayMs = 1000;
		});
		opened.addEventListener('message', (event) => {
			try {
				const payload = JSON.parse(String(event.data));
				if (payload && payload.type === 'threads-changed') {
					onThreadsChanged();
				}
			} catch (error) {
				reportError?.(error);
			}
		});
		opened.addEventListener('close', () => {
			if (!isCurrent()) {
				return;
			}
			socket = null;
			scheduleReconnect();
			onClose?.();
		});
		opened.addEventListener('error', (error) => {
			if (isCurrent()) {
				reportError?.(error);
			}
		});
	}

	function disconnect(): void {
		wasManuallyClosed = true;
		clearReconnectTimer();
		if (socket) {
			socket.close();
			socket = null;
		}
	}

	/** Replaces the socket, as one from before an outage can look open while dead. */
	function reconnect(): void {
		disconnect();
		reconnectDelayMs = 1000;
		connect();
	}

	return {
		connect,
		disconnect,
		reconnect,
	};
}

