# Nailbox

The world's second best e-mail client. (Inspired by Mailbox)

![Screencast from 2016-Feb-08](http://i.imgur.com/SMVtrpD.gif=955x471)

## What makes it so great?

![Screenshot showing "Later" button](http://i.imgur.com/vZyYYP0.png)

Mailbox-style "Show me this e-mail later"

## Can I use this right now?

The software is in an extremely early beta.

* It's not easy to set up.
* It may contain bugs that permanently delete all your e-mails.
* It may contain bugs that permanently delete all the files on your computer.
* It may contain bugs that causes it to forward all your e-mails to everyone on your contact list, airing all your dirty laundry.
* It may contain security flaws allowing anyone on the internet to gain access to your gmail account.

## I didn't read anything in the above section. How do I use it?

Nailbox is a Node.js server with a browser front end. You need Node.js (the
test suite was last run on Node.js 26) and npm, which ships with Node.js.

The steps below use the Vagrant virtual machine included in this repo. If you
already have a Node.js machine, skip to "Install and run" and run the same
commands there.

### Option A: Vagrant virtual machine

* Install [VirtualBox](https://www.virtualbox.org/) and
  [Vagrant](https://www.vagrantup.com/) on your host machine.
* Clone this git repo to your local computer.
* In the repo directory, run `vagrant up`. This creates the guest machine and
  syncs the repo into it at `/home/vagrant/nailbox`.
* Run `vagrant ssh` to open a shell in the guest machine.
* Change into the synced directory with `cd /home/vagrant/nailbox`.
* Install Node.js on the guest machine. The `apt` package is often too old, so
  use [nodejs.org](https://nodejs.org/) or [nvm](https://github.com/nvm-sh/nvm).

### Install and run

* Install the dependencies with `npm install`.
* Build the frontend bundle with `npm run build:frontend`. Rebuild after
  changing anything in `src/frontend`, or use `npm run dev:frontend` to rebuild
  on every change.
* Start the server with `npm start`.
* Open http://localhost:3000 in your web browser on your host machine. The
  first visit opens the setup page, which walks you through connecting Gmail.

The server reads its settings from `data/config.json`. The port defaults to
3000. If you change it, also change the forwarded port in the Vagrantfile so
the host can still reach the server.

### Which hostnames are allowed

Nailbox has no login of its own, so it only answers requests whose `Host`
header names a host it expects (otherwise it replies `421`). This blocks DNS
rebinding. State-changing requests and WebSocket upgrades from a browser must
also come from the same origin (otherwise `403`).

Out of the box only `localhost`, `127.0.0.1` and `[::1]` are allowed. If you
reach a non-Docker install by any other name (a LAN address, a Tailscale
name, a reverse proxy), set `NAILBOX_ALLOWED_HOSTS` to a comma-separated list
of hostnames without ports, for example
`NAILBOX_ALLOWED_HOSTS=nailbox.example.ts.net,192.168.1.20`. Rejections are
logged with a hint.

A reverse proxy must pass the original `Host` header through unchanged.
If it rewrites `Host` (for example to the upstream's address), pages still
load but saving, sending and live updates fail with `403`, because the
browser's `Origin` no longer matches. In nginx use
`proxy_set_header Host $http_host;`.

Other optional environment variables: `NAILBOX_PORT` (overrides `port` in
`data/config.json`) and `NAILBOX_BIND_HOST` (the interface to listen on;
default all interfaces). Invalid values stop the server at startup with an
error.

### Development

* `npm run dev` restarts the server whenever a server-side file changes.
* `npm test` runs the test suite.
* `npx tsc -p tsconfig.json` type-checks the project.

## Add to an iPhone's Home Screen

1. Open Nailbox's `https` address in Safari.
2. Tap **Share**, then **Add to Home Screen**.
3. Open it from the Home Screen once while online: the app has its own storage,
   separate from Safari's.

After that the page opens even when the server can't be reached. This needs a
service worker, which browsers only allow over `https` (or on `localhost`).

### Reading offline

The browser saves the mail list, the labels and display settings, and the
threads near the top of each group (its starred rows and up to 50 others) plus
those you open, up to about 100 MB. At launch the saved mail shows at once and
is then updated. Without a connection (no signal, or Tailscale off) you can still read
it and triage it: archive, delete, report spam, label, hide, star, bundle and
answer follow-up reminders. Replying, summaries, attachments and changing
settings need a connection.

Changes are saved on the device and sent, in order, when Nailbox can be
reached. The line above the list counts those waiting; tap the count to see
them or to undo one (one that may already have been sent can only be undone if
it can be reversed).

* Nothing is sent while the app is closed; it is sent the next time it is open.
* If a reply you haven't seen has arrived by then, the thread isn't archived,
  deleted or labelled: it comes back, and you are told why. A hidden thread
  comes back too.
* Hide times are worked out when you tap, not when the change is sent.
* If your Google sign-in has expired, changes wait until you sign in again.
* **Disconnect** loses the changes still waiting, and so does connecting
  another Gmail account.
* It is only as fresh as the last time Nailbox was open; nothing is downloaded
  in the background while it is closed.
* Attachments and images aren't saved.
* Anyone who can use the unlocked device can read the saved mail.
* **Disconnect** erases it on the device you press it on, and on your other
  devices the next time Nailbox there reaches the server.

## Docker

`compose.yaml` runs Nailbox as its own node on your tailnet, served at
`https://nailbox.<tailnet>.ts.net` (port 443, HTTPS certificate from
Tailscale). No ports are published on the host. Userspace Tailscale can also
forward other ports, including plain HTTP on 3000, to the app, so use the
port-443-only grant below to close those to the rest of your tailnet.

Tailscale runs in a sidecar container (no `NET_ADMIN` or `/dev/net/tun`
needed), and Nailbox shares its network namespace and listens on loopback only.
Funnel (public internet access) is not enabled.

Any host with Docker and Docker Compose can run it, so moving to another
server is a matter of copying the data directory (see "Migrating").

### Prerequisites

* In the Tailscale admin console, enable **MagicDNS** and **HTTPS
  Certificates** (DNS settings page).
* Define a tag, for example `tag:nailbox`, in your tailnet policy file under
  `tagOwners`.
* Create a single-use **auth key** (Settings, Keys) tagged `tag:nailbox`. It is
  only used for the first start, because
  `TS_AUTH_ONCE=true` and the node's identity is kept in a volume.

### Set up

Create a `.env` file next to `compose.yaml` (it is git-ignored), then run
`chmod 600 .env`:

```sh
# Only used for the first start.
TS_AUTHKEY=tskey-auth-...
# The node's hostname plus your tailnet's DNS name (admin console, DNS page).
NAILBOX_PUBLIC_HOST=nailbox.example.ts.net
# Optional; these are the defaults.
NAILBOX_DATA_DIR=./data
TZ=America/Vancouver
```

`TZ` matters because the server uses local weekdays for follow-up reminders.
The data directory must be writable by UID 1000, the `node` user in the
container:

```sh
sudo install -d -o 1000 -g 1000 -m 700 data
docker compose up -d --build
```

Open `https://nailbox.example.ts.net` from a device on your tailnet. The first
visit opens the setup page.

### Deploying with Coolify

The same `compose.yaml` works as a Coolify application (v4.7.7 or later,
because of the variable in the data path).

1. On the server Coolify will deploy to, create a data directory outside
   Coolify's own folders:
   `sudo install -d -o 1000 -g 1000 -m 700 /srv/nailbox/data`
2. In Coolify, add this Git repository as an application on that server, with
   **Compose** as the build strategy and `/compose.yaml` as the Compose file
   location.
3. Under Environment Variables, set `TS_AUTHKEY`, `NAILBOX_PUBLIC_HOST` and
   `NAILBOX_DATA_DIR=/srv/nailbox/data`. Make them available at runtime only,
   so the key isn't passed to image builds.
4. Check that Persistent Storage shows `/srv/nailbox/data` for `/app/data`.
5. Leave Domains empty, since Tailscale handles HTTPS, and leave preview
   deployments off: a preview could share the live data.
6. Deploy.

### Google OAuth redirect URI

In the Google Cloud console, add `https://<NAILBOX_PUBLIC_HOST>/auth/google/callback`
(for example `https://nailbox.example.ts.net/auth/google/callback`) as an
authorized redirect URI of your OAuth client, and use the same value on
Nailbox's setup page.

### Restricting who can reach it

Joining the tailnet is not enough to be safe: restrict which devices can
reach the node. Example grant in the tailnet policy file, allowing only
members of a group to open the site, on port 443 only:

```json
"grants": [
  {
    "src": ["group:nailbox-users"],
    "dst": ["tag:nailbox"],
    "ip":  ["tcp:443"]
  }
]
```

This only restricts anything if your existing rules are narrowed too: Tailscale
rules are additive, so a broad rule such as `*` to `*:*` (the default policy)
still lets everyone reach everything, including `tag:nailbox`. Replace broad
rules with specific ones, and check with the "Preview rules" tool in the admin
console. Also keep `tag:nailbox` out of any rule that lets it reach other
devices; it has no reason to initiate connections.

### Migrating from a non-Docker install

Never run two instances against the same Gmail account's data at once: both
would poll Gmail and overwrite each other's files.

1. Stop the old instance (and make sure nothing restarts it).
2. Copy the contents of its `data/` directory into the new data directory, then
   `sudo chown -R 1000:1000` that directory and `sudo chmod 700` it: it holds
   your OAuth credentials and mail, so only that user should be able to enter it.
3. Start the container as above, then update the OAuth redirect URI.

### Updating

```sh
git pull
docker compose up -d --build
```

Recreating the `tailscale` container also restarts `nailbox`, because they
share a network namespace. That only covers changes made through Compose: if the
`tailscale` container restarts by itself (a crash, say) and the site stops
answering, run `docker compose up -d --force-recreate`.

### Logs

```sh
docker compose logs -f nailbox
docker compose logs -f tailscale
docker compose ps    # shows health
```

Logs are capped at 3 files of 10 MB per container.
