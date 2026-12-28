# Tyxter CLI

Local developer CLI for Tyxter Messaging: sign in on your computer without an
API key, and test webhooks. The default workflow long-polls Tyxter with a sandbox
sign-in or API key and forwards each event payload to a local URL with the same
`tyxter-webhook-id`, `tyxter-webhook-timestamp`, and `tyxter-webhook-signature`
headers as normal webhook delivery.

You do not need to register a normal dashboard webhook endpoint for local
sandbox testing. The listener reads sandbox events through
`GET /v1/webhook-events/listen` and forwards them to your app.

Production listen is available only as an explicit finite diagnostic:
`tyxter listen prod`. It creates a short-lived production listen session, polls
with that session id, and disables the session when the command exits. Use it
for cutover validation, not as a durable production transport.

## Quick Start

> `login` is not released yet: it needs the next versions of this CLI and of the Tyxter API. Until then, use an API key.

Requires Node.js 22.12 or newer. Run the published npm package directly; Docker,
pnpm, and a source checkout are optional:

```bash
npx @tyxter/cli login --sandbox
npx @tyxter/cli listen --from-now --forward-to http://localhost:3000/webhooks/tyxter
```

`login` opens the browser, where an owner or admin of the project approves with one
click. No key to create, copy or store. Without `--sandbox` it signs in to production.
[Sign In](#sign-in) has the details, also for a computer without a browser and for agents.

On a server, in CI or in Docker, use an API key instead:

```bash
# Load TYXTER_API_KEY from your secret manager or ignored local env file.
# It must be a tx_sandbox_ key; keep its value out of command history.
npx @tyxter/cli listen --from-now --forward-to http://localhost:3000/webhooks/tyxter
```

A key is used before a sign-in, so remove `TYXTER_API_KEY` where you want the sign-in.

The listener prints its local signing secret on startup. Set the same value in
your app's webhook verifier. Alternatively, supply a local test secret to both
processes through `TYXTER_WEBHOOK_SECRET`. Treat these values as sensitive.

Run diagnostics from another terminal with the same environment and working
directory:

```bash
npx @tyxter/cli doctor --forward-to http://localhost:3000/webhooks/tyxter
npx @tyxter/cli status
```

State is stored in `.tyxter-cli/` in your current directory. Keep that directory
ignored by git and reuse it across commands. Override it with
`TYXTER_CLI_STATE_DIR` or `--state-dir`.

To install a persistent `tyxter` command, run `npm install --global @tyxter/cli`.
The official compatibility package `tyxter-cli` also works:
`npx tyxter-cli listen --from-now --forward-to http://localhost:3000/webhooks/tyxter`.
It runs the exact matching version of `@tyxter/cli`.

`--from-now` checkpoints existing sandbox events before listening. Omit it when
you want to replay pending events. With no saved cursor, a key that reads production
starts at the end of the stream and replays nothing.

## Sign In

```bash
npx @tyxter/cli login             # production
npx @tyxter/cli login --sandbox   # sandbox
npx @tyxter/cli auth status       # what is used now, and why
npx @tyxter/cli logout --sandbox  # ends the sign-in, here and on the server
```

`login` prints a link and opens it in the browser. The answer comes back to a port on
`127.0.0.1`, open only while the login waits, at most 15 minutes. If the API refuses the
request, the terminal says why and no browser opens.

A computer keeps one sign-in for each environment. `listen prod` uses the production one and
the other commands the sandbox one, just as they need those keys. A new login replaces the one
before it and ends it on the server.

The Tyxter JavaScript SDK owns the file with the sign-ins and renews their tokens, so a running
`listen` continues past the life of one token. The file is private to your user, in
`~/.config/tyxter` (`%APPDATA%\Tyxter` on Windows).

| Setting | Effect |
| --- | --- |
| `--api-url`, `TYXTER_API_URL` | The API to sign in to. Later commands use the API of the sign-in, and refuse to send it to another one. |
| `--profile`, `TYXTER_PROFILE` | Names the stored sign-in, for both environments. Default: `default` for production, `sandbox` for sandbox. |
| `--config-dir`, `TYXTER_CONFIG_DIR` | Directory of the stored sign-ins. |

Every command that uses a sign-in takes these flags, and a flag wins over its variable. The
commands that the CLI prints carry the flags they need. They work from any shell that does not set
`TYXTER_PROFILE` itself. `--profile`
with an API key is refused, because the key would be used.

For a request from another program, `auth token` prints a valid access token and nothing else:

```bash
curl https://api.tyxter.com/v1/account \
  -H "Authorization: Bearer $(npx @tyxter/cli auth token)"
```

`auth status` shows the organization, project and environment of the API key and of each
sign-in, and never a secret. It exits 1 when no credential in use works.

### Without A Browser On This Computer

`login --no-browser` prints a link for any browser. After the approval, the page shows a code
to paste in the terminal. This is the default over SSH and on Linux without a display. For a
Tyxter that is not `https://tyxter.com`, name its dashboard with `--app-url` or `TYXTER_APP_URL`.

### From An Agent Or A Script

Without a terminal, or with `--json`, `login` prints one JSON object and exits 0 at once. A
process it leaves behind waits for the browser:

| Field | Meaning |
| --- | --- |
| `status` | `waiting_for_approval`, or `waiting_for_code` with `--no-browser` |
| `approval_url` | The link for the person who approves |
| `browser_opened` | Whether the link was also opened in this computer's browser |
| `expires_at` | When the link ends |
| `complete_command` | The exact command that finishes this login |
| `next_step` | What to do with these, in words |

`complete_command` waits until the person decided. It exits 0 when this computer is signed in,
or 1 with the reason on stderr, and works also when the approval came first. With
`waiting_for_code`, put the code of the page in place of `CODE` in that command.

## Sandbox Keys From January 19, 2027

On January 19, 2027, 9:00 in São Paulo (12:00 UTC), a `tx_sandbox_` key starts reading its
project's production environment, and what it writes is only checked. See
[Sandbox](https://tyxter.com/docs/sandbox) for the API side of the change.

| Command | With a sandbox key after the change |
| --- | --- |
| `listen`, `checkpoint` | Read production events. A cursor saved before the change starts again at the end of the production stream. |
| `events resend`, `logs tail` | Read production events and deliveries. Earlier sandbox event ids are not found. |
| `simulate inbound`, `tour`, `pnpm tour:demo` | Refused with `dry_run_unsupported`. [Test with a real message](#test-with-a-real-message) instead. |
| `doctor`, `status` | Unchanged. |

`listen` then forwards real events, customer messages included. It says so on stderr before
the first one; with `--json` that is a `tyxter_cli_listen_production_events` line. A `listen` or
`logs tail` that is already running switches too: before the change, stop any whose app or
output must not receive customer data. A `logs tail` that has read sandbox events stops with exit
code 1 when the key changes; run it again to follow production events.

### Test With A Real Message

1. [Connect a WhatsApp number](https://tyxter.com/connect-whatsapp) to the project.
2. Start the listener with the sandbox key:

   ```bash
   npx @tyxter/cli listen --from-now --events message.received \
     --forward-to http://localhost:3000/webhooks/tyxter
   ```

3. From your own phone, send a WhatsApp message to the connected number. The listener forwards
   it with the usual signature headers.

A reply your app sends with the sandbox key is only checked. With a production key it is
really sent. Before the change, a sandbox key reads simulated events only: in step 2, run
`listen prod` with a production key and leave out `--from-now`.

## Use Docker

Build from the cloned repo:

```bash
cp .env.example .env
# Edit TYXTER_API_KEY and TYXTER_WEBHOOK_FORWARD_URL.
docker compose build
docker compose run --rm tyxter-cli checkpoint
docker compose up -d
docker compose run --rm tyxter-cli doctor
docker compose run --rm tyxter-cli status
```

State is stored in the `tyxter-cli-data` Docker volume so the local signing
secret and cursor survive restarts.

`checkpoint` advances the stored cursor to the end of the current sandbox event
stream without forwarding those existing events. Run it before the first
listener start when you are testing with an existing sandbox and do not want old
events replayed. Skip it when you intentionally want to replay pending sandbox
events.

Checkpointing honors `429 Retry-After` responses and retries the current page,
including when invoked by `listen --from-now` or `tour`.

Tour polling also retries rate-limited listen requests without consuming a poll
attempt or repeating simulation, and respects the server polling delay.

## Use The Published Image

Run the image directly:

```bash
docker run --rm \
  -e TYXTER_API_URL=https://api.tyxter.com \
  -e TYXTER_API_KEY=tx_sandbox_... \
  -e TYXTER_WEBHOOK_FORWARD_URL=http://host.docker.internal:3000/webhooks/tyxter \
  -v tyxter-cli-data:/data \
  ghcr.io/tyxter/tyxter-cli:latest listen
```

Or use the image-only Compose file:

```bash
cp .env.example .env
# Edit TYXTER_API_KEY and TYXTER_WEBHOOK_FORWARD_URL.
docker compose -f compose.image.yaml run --rm tyxter-cli checkpoint
docker compose -f compose.image.yaml up -d
docker compose -f compose.image.yaml run --rm tyxter-cli doctor
```

The GHCR image must be visible to your GitHub account or public Docker pulls.
If Docker returns `unauthorized`, either authenticate with `docker login ghcr.io`
using an account that can read the package, or use the source-build Compose path
above.

On Linux, use `--network=host` or an explicit host gateway if
`host.docker.internal` is not available.

For a production diagnostic with the published image, run a one-shot container
instead of starting a long-running service:

```bash
docker run --rm \
  -e TYXTER_API_URL=https://api.tyxter.com \
  -e TYXTER_API_KEY=tx_live_... \
  -e TYXTER_WEBHOOK_FORWARD_URL=http://host.docker.internal:3000/webhooks/tyxter \
  -e TYXTER_WEBHOOK_LISTEN_TTL_SECONDS=300 \
  ghcr.io/tyxter/tyxter-cli:latest listen prod
```

## Commands

```bash
tyxter --version
tyxter login
tyxter login --sandbox
tyxter login --no-browser
tyxter login --json
tyxter login --complete <id>
tyxter login --complete <id> --code <code>
tyxter logout
tyxter auth status
tyxter auth token
tyxter listen
tyxter listen prod --api-key tx_live_... --forward-to http://localhost:3000/webhooks/tyxter
tyxter listen --from-now
tyxter listen --events "message.received,message.delivered"
tyxter listen --print-secret
tyxter checkpoint
tyxter doctor
tyxter status
tyxter status --print-secret
tyxter events resend evt_<id> --forward-to http://localhost:3000/webhooks/tyxter
tyxter logs tail --events message.received --status failed --last 10
tyxter simulate inbound --from +5511988887777 --to +15557650000 --body "hello"
tyxter simulate inbound --channel instagram --from igsid_123 --to ig_business_1 --body "hello"
tyxter tour --from +5511988887777 --to +15557650000
```

`doctor` checks that state is writable, the sandbox listen endpoint accepts the
API key or sign-in, and the forward URL accepts a signed diagnostic webhook. `status`
prints the persisted local signing secret and cursor. `listen --from-now`
performs the same checkpoint before starting the listener, which avoids
forwarding historical events in one command.

Each `doctor` network check has a five-second deadline. Its API probe disables
long polling, and timeouts appear as failed checks in the diagnostic report.

`simulate inbound` and `tour` default to WhatsApp inbound simulation. Pass
`--channel instagram` or set `TYXTER_SIMULATE_CHANNEL=instagram` to seed an
Instagram DM inbound user for local reply-policy testing.

`tour` uses the persisted local signing secret from the same `--state-dir` as
the listener. It leaves the listener's stored cursor unchanged. An explicit
`--secret` or `TYXTER_WEBHOOK_SECRET` overrides the stored secret; any nonempty
local test secret is supported.

Unknown commands, unknown or unsupported flags, missing flag values, and extra
positional arguments exit with an error. Boolean flags can appear before a
subcommand, such as `tyxter listen --once prod`.

`listen` uses bounded long polling by default (`TYXTER_WEBHOOK_WAIT_MS=25000`),
backs off idle loops up to `TYXTER_WEBHOOK_MAX_POLL_INTERVAL_MS=30000`, adds
small jitter, and honors server `429 Retry-After` responses. The Tyxter API
still enforces abuse protection server-side; CLI timing settings are for local
developer ergonomics, not security.

Jitter never shortens the server's `next_poll_after_ms` delay.

Forwarding to the local webhook has a 30-second response deadline and stops
when the listener is interrupted. The cursor is saved only after a complete
batch, so an interrupted event may be replayed when the listener restarts.

A failed forward (a non-2xx answer, the 30-second deadline, or a refused
connection) does not stop the listener. The CLI reports it on stderr with the
event id, the event type, the failure and the `npx @tyxter/cli events resend` command
that replays it, then forwards the next events. The cursor still advances past
that page, so the listener does not retry the failed event; replay it once your
handler is fixed. With `--json`, the report is a
`tyxter_cli_listen_forward_failed` JSON line on stderr. `listen --once` exits 1
when any of its forwards failed. `listen prod` reports failures without a replay
command, because `events resend` accepts only sandbox keys.

`listen prod` requires a production sign-in or a `tx_live_...` key and is
intentionally finite. By default it opens a five-minute listen session
(`TYXTER_WEBHOOK_LISTEN_TTL_SECONDS=300`), passes `listen_session_id` to
`GET /v1/webhook-events/listen`, and calls
`DELETE /v1/webhook-events/listen-sessions/:id` during cleanup. It does not
persist production cursors; the local state file is used only for the signing
secret that your local receiver verifies.

Production session creation honors `429 Retry-After`, reporting each wait on
stderr. Waiting and polling share the run's TTL budget. If the required wait
cannot fit, the command exits 1 with the rate limit and time to wait. Ctrl+C
during a rate-limit wait exits cleanly without creating a session.

`TYXTER_WEBHOOK_POLL_INTERVAL_MS` is the base retry/backoff interval. It is not
a fixed tight polling loop when no events are available.

Use `--events` or `TYXTER_WEBHOOK_EVENTS` to listen for multiple event types.
The older `--event-type` and `TYXTER_WEBHOOK_EVENT_TYPE` options still work for
single-event filters. Quote comma-separated `--events` values in shell examples
so the CLI receives one argument.

`listen --print-secret` and `status --print-secret` print only the local signing
secret and exit, which is useful for wiring a receiver without exposing the
full state file. `listen --json` and `logs tail --json` write JSON Lines for
streaming consumers. With `listen --from-now --json`, the checkpoint is emitted
as a `tyxter_cli_listen_checkpoint` line before the listener starts. Finite
commands use compact JSON when `--json` is set.

`events resend` replays one listen event to a local `--forward-to`
target using the CLI signing secret. It accepts either the raw listen event id
or the payload id with the `evt_` prefix. This is local replay, not server-side
delivery to registered webhook endpoints.

`logs tail` follows registered webhook delivery events from
`GET /v1/webhook-events`. By default it starts from now; add `--last N` to print
recent historical events before tailing. It follows additional pages when more
than 100 new events arrive between polls.

With `--status`, the CLI scans the complete matching history on startup and on
each polling pass so older events that newly match the status are observed.
Large histories require more API requests per pass. Rate-limit responses delay
the next request according to `Retry-After`. Without `--status`, tailing stops
at the previously observed page boundary and retains only the current head ids.

If your local app verifies webhook signatures, configure it with the same local
secret used by the CLI. Either set `TYXTER_WEBHOOK_SECRET` yourself and pass the
same value to the receiver, or read the generated value from `tyxter status` and
set the receiver's `TYXTER_WEBHOOK_SIGNING_SECRET` to that value.

## Docker Network Forwarding

When the receiver runs as another Compose service, use that service name in
`TYXTER_WEBHOOK_FORWARD_URL` instead of `host.docker.internal`:

```yaml
services:
  receiver:
    image: your-local-receiver
    environment:
      TYXTER_WEBHOOK_SIGNING_SECRET: ${TYXTER_WEBHOOK_SECRET}

  tyxter-cli:
    environment:
      TYXTER_WEBHOOK_FORWARD_URL: http://receiver:3000/webhooks/tyxter
      TYXTER_WEBHOOK_SECRET: ${TYXTER_WEBHOOK_SECRET}
```

For an n8n-style local service, the forward URL can use the Compose service
host, for example
`http://mock-n8n:5678/webhook/tyxter-ai-reply`.

## Test Real Delivery With A Quick Tunnel

`listen` reads events from the listen stream, so it never exercises Tyxter's
real delivery path. To see real deliveries (signed with the endpoint's own
secret, retried on failure, recorded as delivery attempts), put your local app
behind a Cloudflare Quick Tunnel and register a temporary sandbox webhook
endpoint for it. Quick Tunnels need no Cloudflare account.

This works while your sandbox key simulates messages, until
[January 19, 2027](#sandbox-keys-from-january-19-2027). After that, creating an endpoint with
a sandbox key is only checked: the answer is a `dry_run` object with no `signing_secret`.

1. Start your app, then the tunnel:

   ```bash
   cloudflared tunnel --url http://localhost:3000 --output json
   ```

   With `--output json`, the public URL appears inside a log `message`, not as
   its own field. Extract it with the pattern
   `https://[a-z0-9-]+\.trycloudflare\.com`. The tunnel is ready when a
   `Registered tunnel connection` line appears.

2. Register the endpoint with your sandbox key. Webhook endpoint URLs must be
   HTTPS, which the tunnel provides:

   ```bash
   curl -sS https://api.tyxter.com/v1/webhook-endpoints \
     -H "Authorization: Bearer $TYXTER_API_KEY" \
     -H "Content-Type: application/json" \
     -H "Idempotency-Key: tunnel-$(date +%s)" \
     -d '{"url":"https://<words>.trycloudflare.com/webhooks/tyxter","subscribed_events":["message.received"],"description":"tyxter-cli quick tunnel"}'
   ```

   The response returns `signing_secret` once: a 64-character hex string, used
   as-is. Give it to your app's verifier (restart the app or reload its
   config) before you fire an event: real deliveries are signed with the
   endpoint's secret, not the CLI's local secret.

3. Stop `tyxter listen` while you test delivery. Otherwise your app receives
   each event twice: once forwarded by the listener, once delivered.

4. Fire an event and watch the delivery:

   ```bash
   tyxter simulate inbound --from +5511988887777 --to +15557650000 --body "hello"
   tyxter logs tail --events message.received
   ```

   `logs tail` keeps following until you stop it with Ctrl-C.

   To exercise retries, make your route return a 5xx once. The next attempt
   follows 30 seconds later.

5. Delete the endpoint before you stop the tunnel:

   ```bash
   curl -sS -X DELETE https://api.tyxter.com/v1/webhook-endpoints/<id> \
     -H "Authorization: Bearer $TYXTER_API_KEY"
   ```

   The URL stops working when `cloudflared` exits, and the next run gets a new
   hostname. A forgotten endpoint keeps retrying the dead URL. After 20
   consecutive failed deliveries, Tyxter disables it and notifies your account.

Limits:

- Sandbox keys only. Do not route production payloads (real phone numbers and
  messages) through a Quick Tunnel.
- Quick Tunnels are meant for testing: no uptime guarantee, and at most 200
  requests in flight.
- The URL is public. Verify `tyxter-webhook-signature` before trusting a
  request. Email-protected tunnels (`--allowed-mail`) need a browser sign-in,
  so Tyxter cannot deliver to them.
- Some corporate networks block `trycloudflare.com`. The listener needs only
  outbound HTTPS to the Tyxter API, so it keeps working there.

## Agent-Driven App Tests

This repo includes a Codex skill at `.agents/skills/test-sandbox-webhooks`.
Use it when asking Codex or Claude Code to test a customer app with the CLI
container. The skill tells the agent how to discover the app webhook route, run
the listener, execute `doctor`/`status`, simulate a sandbox inbound event, and
report evidence from both the CLI and the app.

## Contributing

Customer bug reports, setup notes, and focused pull requests are welcome. Read
`CONTRIBUTING.md` and `ISSUE_GUIDELINES.md` before opening a public issue or
pull request, especially the redaction rules for API keys, webhook secrets,
phone numbers, and payloads.

## Run Locally Without Docker

```bash
pnpm install
pnpm dev -- listen \
  --api-url https://api.tyxter.com \
  --api-key tx_sandbox_... \
  --forward-to http://localhost:3000/webhooks/tyxter \
  --from-now
```

The default local state directory is `.tyxter-cli`. Override it with
`--state-dir` or `TYXTER_CLI_STATE_DIR`.

State updates use a process lock and atomic replacement. On POSIX systems, the
state directory is private (0700) and its secret-bearing files are private (0600).
The default `.tyxter-cli/` directory is excluded from Git and Docker build context.
Keep custom state directories out of version control too.

For a one-off production diagnostic, run the finite command directly and let it
exit:

```bash
pnpm dev -- listen prod \
  --api-url https://api.tyxter.com \
  --api-key tx_live_... \
  --forward-to http://localhost:3000/webhooks/tyxter \
  --ttl-seconds 300
```

## Tour Receiver Demo

The demo script starts a localhost webhook receiver, runs the tour command
against it, and verifies the forwarded signature.

```bash
TYXTER_API_KEY=tx_sandbox_... pnpm tour:demo
```

Optional environment variables: `TYXTER_API_URL`, `TYXTER_TOUR_PORT`,
`TYXTER_WEBHOOK_SECRET`, `TYXTER_SIMULATE_FROM`, `TYXTER_SIMULATE_TO`, and
`TYXTER_SIMULATE_BODY`.

## Security Notes

- On your own computer, prefer `login` to a key: its tokens are short-lived, stay out of your
  shell and project files, and end with `logout` or on the API keys page of the dashboard.
- `auth token` prints a secret. Use it inside a command, not in logs or issues.
- Use sandbox keys for the default listener, checkpoint, doctor, tour, simulate,
  and local resend commands.
- Use live keys only with `listen prod`, which opens a short-lived session and
  disables it on exit.
- From January 19, 2027, sandbox keys read production too. Treat forwarded payloads as
  customer data.
- The Tyxter API rate-limits listen calls and returns `Retry-After` when
  clients exceed the server-side budget.
- Do not paste `status` output into public issues; it includes the local signing secret.
- The listener persists only its signing secret and cursor, not webhook payloads.
- Verify signatures against the raw request body in your app.

## Releases

Build tooling pins npm 12.2.0 and pnpm 12.14.0. Development requires Node 22.22.2+
or 24.15+; the CLI runtime retains support for Node 22.12+.
TypeScript 7 and Vitest 5 are development dependencies. The container ships
compiled JavaScript and production dependencies only.

Pull requests and image publishing run typecheck, tests, package validation,
dependency audit, and container smoke checks. Container checks cover linux/amd64
and linux/arm64. The runtime uses Node 24 in a distroless image with no shell or
package manager and preserves uid/gid 999 for existing Docker volumes.

Release tags must exactly match `v<package.json version>`. Only plain stable
version tags update `latest`. Containers are published only on matching version
tags; pushes to `main` and pull requests run validation without publishing.
Prerelease tags publish versioned images without replacing `latest`.

For npm packaging, `pnpm pack` builds a clean `dist` and includes only runtime
files and documentation. `pnpm check:package` checks the package contents without
publishing. Tests are excluded from the production build.

For programmatic listener consumers, the final result retains at most the most
recent 1,000 event ids by default (configurable with `retainedEventIds`). Delivery
counts remain cumulative, and `onBatch` receives every forwarded id.

After a version tag passes validation and its container is published, GitHub
Actions creates a GitHub release. Its notes are that version's section of
[`CHANGELOG.md`](./CHANGELOG.md), the npm and container image references, and
GitHub's generated list of merged pull requests. A version without a changelog
section fails `pnpm test` and the tag workflow. Stable versions are marked
latest; other versions are marked as prereleases. Rerunning the workflow
preserves an existing release.

## License

[MIT](LICENSE) — Copyright (c) 2026 Tyxter.
