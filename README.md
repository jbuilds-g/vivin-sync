# VIVIN Sync

Independent WebSocket backend for [VIVIN](https://github.com/jbuilds-g/vivi-next)'s Listen Together feature. It synchronizes listening rooms, not audio streams.

## Features

- Room creation and host-approved joining, with eight-character room codes.
- Playback, seeking, queue and optional volume synchronization.
- Buffer readiness and timeouts, chat, track suggestions, host transfer and participant removal.
- Reconnectable sessions with a ten-minute disconnect grace period.
- Cloudflare Durable Object storage and hibernatable WebSockets.

The server implements the existing client's JSON protocol (including JSON sent in binary WebSocket frames). It does not advertise Protobuf support, so current clients continue using JSON. The server does not need YouTube credentials, user accounts or an audio database.

## Deployment

Requirements: Node.js 22 or newer, npm and a Cloudflare account with Workers and SQLite-backed Durable Objects enabled. The initial design can use the free plan, subject to Cloudflare's [usage limits](https://developers.cloudflare.com/durable-objects/platform/pricing/).

### Separate production and development

Use two Workers with independent SQLite-backed Durable Object storage. Do not deploy development commits to the production Worker.

| Worker | Git branch | Deploy command |
| --- | --- | --- |
| `vivin-sync` | `main` | `npx wrangler deploy` |
| `vivin-sync-development` | `development` | `npx wrangler deploy --env development` |

For the initial development deployment, use:

```sh
npm install
npm test
npx wrangler login
npx wrangler deploy --env development
```

Once both Workers exist, connect this repository to each in Cloudflare Workers Builds, select the corresponding branch, and set its deploy command from the table. Disable preview builds for both Workers so unrelated branch pushes do not deploy to them. Keep the build command empty and root directory at the repository root.

If the first build used the wrong branch, correct the Worker's branch settings and push a new commit on the intended branch to start a fresh build rather than retrying the old commit.

Test the development endpoint first. Only fast-forward `main` after testing passes. The production Worker can then deploy from `main` without affecting development rooms.

Wrangler prints your Worker URL, such as `https://vivin-sync-development.example.workers.dev`. The matching WebSocket endpoint uses `wss://` instead of `https://`.

- `GET /health`: HTTP health response.
- `GET /` with a WebSocket upgrade: synchronization endpoint.
- `GET /listen?code=XXXXXXXX`: room invitation landing page.

### Test with VIVIN

1. Open Listen Together settings, choose **Custom server** and enter the Worker WebSocket URL.
2. Set the same custom server on a second device.
3. Create a room on one device and join it with the room code from the other.
4. Test host approval, playback, seeking, queue changes, suggestions, reconnecting and leaving.
5. Only after testing, change VIVIN's default server and invitation URL to point to your deployment.

Existing stable app versions may still generate invitations pointing to the original service. Use the room code during initial testing. An invitation here opens the existing VIVIN deep link; both participants must already use this server.

## Privacy and operating limits

The server stores temporary room state, participant display names, random session tokens, track metadata, and pending requests; chat is relayed rather than persisted. It does not intentionally log message contents, tokens or listening history. Rooms are deleted when the last member leaves or disconnected members expire.

The initial deployment uses a single named Durable Object because the existing client connects before sending its room code. This is suitable for testing and small deployments, not unbounded public traffic. Application limits include 100 rooms, 256 connections, 24 participants and pending guests per room, 300 queue entries, and per-connection message limits. Free-tier quotas, deployments and network failures can interrupt sessions. Load testing and room sharding would be needed before a larger rollout.

## Development

```sh
npm test
npm run dev
```

The Node tests exercise the protocol handlers with simulated sockets and storage. Deploy and test actual Android clients before making the endpoint the app default.

## License

GNU Affero General Public License v3.0. See [LICENSE](LICENSE).

This backend is independently implemented against the client protocol in VIVIN. It does not reuse the original Vivi Music server's implementation.
