# Youtubify Vibe signaling relay

A tiny WebSocket relay for the Vibe WebRTC handshake. Clients connect to
`wss://signaling.youtubify.dev/<roomId>?role=host` or `?role=guest`. The relay lets a host bring
up to 9 guests into a room (10 participants total); guests only ever talk to the host and never to
each other. It stores nothing and logs no message contents.

## Limits and lifetime

- At most 1 host and 9 guests per room; a second host is closed with `host taken`, the 10th guest
  with `room full`, and any missing/unknown role with `bad role`.
- At most 10 connections per IP, 1000 open rooms, 16 KB per WebSocket message.
- A guest may send at most 200 messages; the host gets 2000 because it runs one handshake per guest.
- A room lives while the host is connected, up to 12 hours. Guests waiting without a host expire
  after 10 minutes. When the host leaves, every guest receives `host-left` and the room is deleted.

## Protocol

The relay gives every connection a random id (8 bytes, base64url) and speaks JSON:

Relay → client, always marked with a top-level `relay` field:

```json
{ "relay": "hello", "id": "...", "role": "host" }
{ "relay": "turn", "urls": ["turn:..."], "username": "expiry:vibe", "credential": "..." }
{ "relay": "host", "id": "..." }
{ "relay": "host-left" }
{ "relay": "peer-joined", "id": "..." }
{ "relay": "peer-left", "id": "..." }
```

`hello` is first, then `turn` (when configured). A guest gets `host` once a host is in the room
(with the host's id); a host gets `peer-joined`/`peer-left` for each guest.

Client → relay:

```json
{ "to": "<peer id>", "data": <message> }
```

Guests may only reach the host: the relay ignores their `to` value and always forwards to the
host. The host may send to any current guest id; unknown targets are dropped. Everything received
from another client is wrapped as `{ "from": "<id>", "data": <message> }`, so a client can never
forge a top-level `relay` message.

## Web guest

`public/vibe/index.html` is the invite page. Besides handing the link to the app, it can join the
Vibe from any browser ("Join from your browser"): it connects like the app's guest and checks the host's
certificate fingerprint from the link. It plays no music. It shows the host's song, position and queue, and sends the
same commands as the app's guest: play/pause, previous/next, seek, shuffle, play / move / remove a queue
song (drag it by its grip or use the arrow keys), clear the queue, and add YouTube or YouTube Music song and playlist links (to the queue or to
play next). The host app needs no change; everything stays in this one file, so Caddy's rewrite of
`/vibe/*` to `index.html` keeps working. `link.test.mjs` tests its link and fingerprint helpers.

## Run locally

```sh
cd packages/vibe-signal
npm install
npm test        # starts relays on random ports, including multi-client routing tests
npm start       # listens on 127.0.0.1:8787 (PORT / HOST override)
```

## Deployment

On the VPS (Debian/Ubuntu, Node 20+):

1. DNS: an `A` (and optionally `AAAA`) record for `youtubify.dev` and `signaling.youtubify.dev`
   pointing to the VPS IP.
2. Copy the `packages/vibe-signal` directory to `/opt/youtubify-vibe/packages/vibe-signal`, then:

   ```sh
   cd /opt/youtubify-vibe/packages/vibe-signal
   npm install --omit=dev
   useradd --system --no-create-home --shell /usr/sbin/nologin youtubify-vibe
   chown -R root:root /opt/youtubify-vibe
   ```

3. Install the systemd unit and start it:

   ```sh
   cp youtubify-vibe-signal.service /etc/systemd/system/
   systemctl daemon-reload
   systemctl enable --now youtubify-vibe-signal
   systemctl status youtubify-vibe-signal
   ```

4. Install Caddy and copy the included `Caddyfile` to `/etc/caddy/Caddyfile`, then
   `systemctl reload caddy`. Caddy obtains Let's Encrypt certificates automatically and serves
   `https://youtubify.dev/vibe` from `/opt/youtubify-vibe/packages/vibe-signal/public` as the static
   hand-off page.

Open ports 80 and 443 in the VPS firewall. The Node relay itself binds to `127.0.0.1:8787` and
is only reachable through Caddy over TLS. To verify:

```sh
curl -I https://youtubify.dev/vibe
```

The app uses `VIBE_SIGNAL_URL = "wss://signaling.youtubify.dev"` from
`src/renderer/youtubify/state/vibeProtocol.ts`.

## TURN (coturn)

The app has no TURN password built in. When a client enters a room, the relay first sends it
credentials that expire after 12 hours (TURN REST API, HMAC-SHA1 over `<expiry>:vibe`). coturn
checks them with the same shared secret:

```ini
# /etc/turnserver.conf
use-auth-secret
static-auth-secret=<long random secret>
realm=youtubify.dev
fingerprint
no-cli
# Never relay to the VPS itself or to private networks
no-multicast-peers
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=::1
denied-peer-ip=fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff
denied-peer-ip=fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff
```

Remove any old `user=` / `lt-cred-mech` lines. The relay gets the same secret from
`/etc/youtubify-vibe-signal.env` (owned by root, mode 600):

```sh
TURN_SECRET=<same long random secret>
TURN_URLS=turn:<vps-ip>:3478?transport=udp,turn:<vps-ip>:3478?transport=tcp
```

Then `systemctl restart coturn youtubify-vibe-signal`. Without `TURN_SECRET` the relay sends no
credentials and the app falls back to STUN only.
