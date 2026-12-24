# Checking UI changes in a real browser

Never use `main.mts` for this: it reads and writes the real mail in `data/`, whose path is hardcoded. Write a small fake Express server in a temporary directory instead, run it with `node --import tsx`, and drive a headless browser against it.

**Fake server**

- Run `npm run build:frontend` first. Serve `renderIndexPage` (`src/server/views/index_page.tsx`) with the paths from `public/assets/manifest.json`, and `public/` under `/public`.
- Keep a made-up mailbox in memory. Answer `GET /api/mailbox` with `mailboxWindow` (`src/shared/mailbox.ts`) and change it with `applyAction` (`src/shared/mailbox_actions.ts`), so that it behaves like the real server.
- Broadcast changes with `createThreadUpdatesNotifier` (`src/server/services/thread_updates_notifier.ts`), passing it the HTTP server's `upgrade` events.
- Decide whether to refuse an action (409) from the `seenMessageIds` the client sent, as the real server does.
- Serve `/service-worker.js` too (the manifest's `service_worker.ts`), or the page won't load offline.
- Log every request, and answer unknown ones with a logged 404, so that missing routes are noticed.

**Browser**

- Start `chromium --headless=new --remote-debugging-port=<port> --user-data-dir=<new directory>` and control it over the DevTools websocket; Node's built-in `WebSocket` is enough. With its own ports and profile, each scenario can run beside the others.
- Print the page's exceptions and `console.error` calls.

**Worth simulating**

- Slow, failing, stalled (never answered) and trickling responses. Chrome holds back a second GET for the same URL while the first is running, unless it is sent with `no-store`; unit tests with a fake fetch can't show this.
- Being offline, in two ways: kill the server (requests fail at once) and freeze it with `SIGSTOP` (requests hang, like Tailscale being off). They take different paths: only the frozen one waits for the 2-second page limit and the 8-second status check.
- Storage that hangs: replace `IDBFactory.prototype.open` with a function that never answers, before the page loads. Check what is really on the device by counting the records in IndexedDB, not by what the page says.
- An answer that is lost: carry out the request, then drop the connection. Also close the page while it is sending. For both, the fake server must keep its state across restarts.
- Another Gmail account connected while the page is offline, and an expired sign-in.
- Two tabs. One in the background takes about 5 seconds to catch up with 300 quick changes, so wait for it before comparing the lists.
- The clock set back, by replacing `Date.now` in the page.
- A reply arriving while its thread is open, with a draft in progress and the thread scrolled part-way.
- A phone-sized window (`--window-size=500,850`). This doesn't show how Safari on the iPhone behaves, e.g. scroll anchoring or the on-screen keyboard, so say that it is untested.
