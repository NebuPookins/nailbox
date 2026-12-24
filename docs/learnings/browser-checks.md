# Checking UI changes in a real browser

Never use `main.mts` for this: it reads and writes the real mail in `data/`, whose path is hardcoded. Write a small fake Express server in a temporary directory instead, run it with `node --import tsx`, and drive a headless browser against it.

**Fake server**

- Run `npm run build:frontend` first. Serve `renderIndexPage` (`src/server/views/index_page.tsx`) with the paths from `public/assets/manifest.json`, and `public/` under `/public`.
- Keep a made-up mailbox in memory. Answer `GET /api/mailbox` with `mailboxWindow` (`src/shared/mailbox.ts`) and change it with `applyAction` (`src/shared/mailbox_actions.ts`), so that it behaves like the real server.
- Broadcast changes with `createThreadUpdatesNotifier` (`src/server/services/thread_updates_notifier.ts`), passing it the HTTP server's `upgrade` events.
- Decide whether to refuse an action (409) from the `seenMessageIds` the client sent, as the real server does.
- Log every request, and answer unknown ones with a logged 404, so that missing routes are noticed.

**Browser**

- Start `chromium --headless=new --remote-debugging-port=<port> --user-data-dir=<new directory>` and control it over the DevTools websocket; Node's built-in `WebSocket` is enough. With its own ports and profile, each scenario can run beside the others.
- Print the page's exceptions and `console.error` calls.

**Worth simulating**

- Slow, failing, stalled (never answered) and trickling responses. Chrome holds back a second GET for the same URL while the first is running, unless it is sent with `no-store`; unit tests with a fake fetch can't show this.
- A reply arriving while its thread is open, with a draft in progress and the thread scrolled part-way.
- A phone-sized window (`--window-size=500,850`). This doesn't show how Safari on the iPhone behaves, e.g. scroll anchoring or the on-screen keyboard, so say that it is untested.
