# AGENTS.md

Guidance for AI coding agents (Codex, Claude Code, etc.) working in this repo.
`CLAUDE.md` is a symlink to this file — keep edits here.

## What This Repo Is

Tyxter CLI is a local Node.js + TypeScript tool that long-polls Tyxter's listen
endpoint (`GET /v1/webhook-events/listen`) and forwards each event to a
local URL, re-signing the payload with the same `tyxter-webhook-id`,
`tyxter-webhook-timestamp`, and `tyxter-webhook-signature` headers as real
delivery. Customers use it to test webhook handlers without exposing a public
URL or registering a dashboard endpoint.

Commands take an API key, or the sign-in that `tyxter login` stored. A key wins. The `tyxter`
SDK (`tyxter/sign-in`) owns the file with the sign-ins, its lock and the renewal of tokens:
never read, write or parse that file here. `src/credentials.ts` turns either credential into a
`fetchFn` that puts the token of the moment in each request, so pass that `fetchFn` to every API call.

Normal listener commands use sandbox keys. The only live-key path is
`listen prod`, an explicit finite diagnostic that creates a short-lived
production listen session, passes `listen_session_id` while polling, and
disables the session on exit. It is not a durable production transport.
Session creation honors `429 Retry-After` with an interruptible wait reported
on stderr. Creation retries and polling share the run's finite TTL budget;
a wait that cannot fit exits with the rate limit and required wait time.

From January 19, 2027 (12:00 UTC) the API lets a sandbox key read its project's production
environment and only checks its writes. The CLI has no date logic: it reacts to what the API
answers. `listen` reports the first event whose payload says `environment: production` before
forwarding it, and `simulate inbound` and `tour` turn the API's `dry_run_unsupported` refusal
into the real-message test. `GET /v1/account` still calls such a key `sandbox`, so it cannot
tell them apart.

State (local signing secret + cursor) lives in the `tyxter-cli-data` Docker
volume, or in `.tyxter-cli/` when running outside Docker.

Normal listener runs send `wait_ms=25000`, back off idle loops up to
`TYXTER_WEBHOOK_MAX_POLL_INTERVAL_MS`, and honor server `429 Retry-After`
responses. `TYXTER_WEBHOOK_POLL_INTERVAL_MS` is the base interval, not a fixed
tight loop. `TYXTER_WEBHOOK_EVENTS` accepts comma-separated event filters. The
API still owns abuse protection server-side.

Checkpointing retries rate-limited pages and honors `Retry-After`, including
when invoked by `listen --from-now` and `tour`.

Tour polling also retries rate-limited listen requests without consuming a poll
attempt or repeating simulation, and respects the server polling delay.

Listener jitter preserves the server's `next_poll_after_ms` lower bound. Each
`doctor` network check has a five-second deadline; its API probe sends `wait_ms=0`.

A failed local forward (non-2xx, timeout, refused connection) does not stop the
listener: it is reported on stderr with its `events resend` command, and the
cursor moves past the page. `listen --once` exits 1 when a forward failed.

## Repo Map

- `src/main.ts` — CLI entrypoint and command dispatcher.
- `src/args.ts` — `parseCli` and help text. Adjust here when adding flags.
- `src/http.ts` — HTTP failures and bounded request/cancellation helpers.
- `src/credentials.ts` — key or stored sign-in for a command, with its environment check.
- `src/login.ts` — `login` in a terminal, as JSON with a background process, and `--complete`.
- `src/login-callback.ts` — the 127.0.0.1 server that takes the browser's one answer.
- `src/login-file.ts` — the 0600 file one JSON login shares between its processes.
- `src/oauth.ts` — approval request, code exchange and revocation.
- `src/command.ts` — writes every command the CLI prints, with the flags its target needs.
- `src/browser.ts` — opens a link without a shell.
- `src/auth.ts` — `auth status`, `auth token` and `logout`.
- `src/checkpoint.ts` — advances the listen cursor without forwarding events.
- `src/events.ts` — local replay for one listen event.
- `src/listen-session.ts` — create/disable finite production listen sessions.
- `src/logs.ts` — webhook delivery log tailing via `/v1/webhook-events`.
- `src/listener.ts` — long-running poll + forward loop.
- `src/simulate.ts` — `simulate inbound` (creates one sandbox event).
- `src/tour.ts` — checkpoint old events, simulate one, watch it land.
- `src/doctor.ts` / `src/status.ts` — health checks and state read.
- `src/signature.ts` — re-signs forwarded payloads.
- `src/state.ts` — secret + cursor persistence under `--state-dir`.
- `src/schemas.ts` — Zod schemas for API payloads.
- `src/*.test.ts` — Vitest suites colocated with sources.
- `scripts/tour-demo.mjs` — local tour receiver demo used by `pnpm tour:demo`.
- `scripts/release-metadata.mjs` — validates tag/version agreement, stable channel eligibility,
  and that `CHANGELOG.md` has a section for the version (the release notes).
- `CHANGELOG.md` — one section per version; user-visible changes go under `## [Unreleased]`.
- `scripts/check-package.mjs` — verifies npm package contents before release.
- `packages/tyxter-cli/` — npm compatibility executable pinned to the exact `@tyxter/cli` release.
- `tsconfig.build.json`, `vitest.config.ts` — exclude tests from the production build and compiled output from test discovery.
- `compose.yaml`, `compose.image.yaml`, `Dockerfile` — container plumbing.
- `.agents/skills/test-sandbox-webhooks/` — bundled Codex/Claude skill for
  driving the CLI against a customer app.

## Default Task: Run The Listener

Prefer `npx @tyxter/cli listen --from-now --forward-to http://localhost:<port>/<path>`
with Node 22.12+ when Docker is unavailable or the user wants npm. Read the sandbox
key from `TYXTER_API_KEY`; do not put credentials in command history. No pnpm or
source build is needed. State defaults to `.tyxter-cli/` in the working directory;
reuse that directory for `npx @tyxter/cli doctor` and `npx @tyxter/cli status`.
The official `npx tyxter-cli` compatibility package runs the same CLI.

For Docker, follow the workflow below.

On the user's own computer, `npx @tyxter/cli login --sandbox` replaces the key: run it, follow
`next_step` in the JSON it prints, and leave `TYXTER_API_KEY` unset.

For Docker, assume the user already has a sandbox API key (`tx_sandbox_...`). Do not ask
them to register a dashboard webhook for local sandbox testing — that is what
this listener replaces.

1. If `.env` is missing, copy `.env.example` to `.env` and ask for:
   - `TYXTER_API_KEY` (must start with `tx_sandbox_`)
   - `TYXTER_WEBHOOK_FORWARD_URL` (use `http://host.docker.internal:<port>/<path>`
     when the listener runs in Docker and the app runs on the host)
2. Checkpoint existing sandbox events when this is a first run for an existing
   sandbox and the user does not want historical replay:
   ```bash
   docker compose build
   docker compose run --rm tyxter-cli checkpoint
   ```
3. Start the listener — build from source by default:
   ```bash
   docker compose up -d --build
   ```
   Use the published image when the user asks to skip building:
   ```bash
   docker compose -f compose.image.yaml up -d
   ```
4. Run health checks:
   ```bash
   docker compose run --rm tyxter-cli doctor
   docker compose run --rm tyxter-cli status
   ```
5. Fire a sandbox event when an end-to-end check is needed. If `simulate inbound` answers
   `dry_run_unsupported`, the key reads production: follow "Test With A Real Message" in
   `README.md` instead, and treat what arrives as customer data.
   ```bash
   docker compose run --rm tyxter-cli simulate inbound \
     --from +5511988887777 \
     --to +15557650000 \
     --body "hello from Tyxter"
   ```
   Prefer `tour` when you also want to checkpoint pre-existing events:
   ```bash
   docker compose run --rm tyxter-cli tour \
     --from +5511988887777 --to +15557650000
   ```
6. Report back with:
   - whether the container is running
   - whether `doctor` passed (note diagnostic-only failures separately)
   - the local signing secret from `status`
   - the latest forwarded event or error from
     `docker compose logs --tail=50 tyxter-cli`

If the user asks to test a customer app with the listener + app combo, use the
`.agents/skills/test-sandbox-webhooks` skill — it owns the end-to-end flow.

## Local (No Docker) Workflow

```bash
pnpm install
pnpm dev -- listen \
  --api-url https://api.tyxter.com \
  --api-key tx_sandbox_... \
  --forward-to http://localhost:3000/webhooks/tyxter
```

State defaults to `./.tyxter-cli/`; override with `--state-dir` or
`TYXTER_CLI_STATE_DIR`.

## Coding Rules

- TypeScript 7 strict, Vitest 5, ESM (`"type": "module"`), Node `>= 22.12`. Always import
  with explicit `.js` extensions from `.ts` sources (e.g. `./args.js`).
- Validate every external payload with Zod schemas in `src/schemas.ts`. Never
  trust raw JSON from the API or the forwarded request body.
- Re-use `HttpStatusError` from `src/http.ts` for HTTP failures so `main.ts`
  can render them with response bodies attached.
- Keep secrets and cursors flowing through `src/state.ts`. Do not read or
  write the state directory from other modules.
- Add a Vitest file next to any new module (`feature.ts` →
  `feature.test.ts`). Mock network calls; do not hit `api.tyxter.com` in tests.
- Match existing logging style: single-line, present tense, no emoji, no
  trailing punctuation noise.
- Keep streaming `--json` output as JSON Lines only. Do not mix human status
  text into `listen --json` or `logs tail --json`.

## Quality Gates

Before declaring work done:
```bash
pnpm typecheck
pnpm test
pnpm build
pnpm check:package
pnpm audit
```
Rebuild the container (`docker compose build`) if you changed anything under
`src/`, `package.json`, `pnpm-lock.yaml`, or the `Dockerfile`.

## Safety Rules

- `tour` resolves its signing secret through `src/state.ts`; its cursor stays ephemeral.
- State updates use a cross-process lock and private directory/file permissions.
- Unknown commands, unsupported flags, and missing flag values must fail rather than fall back silently.
- `--version`/`-V` prints the package version without requiring credentials.
- Build tooling pins npm 12.2.0 and pnpm 12.14.0; npm 12 requires Node 22.22.2+ or 24.15+.
- Install pnpm directly with `npm install -g --allow-scripts=pnpm pnpm@12.14.0`, without Corepack.
- Publishing depends on build validation for Node 22.22.2/24, runtime tests for Node 22.12,
  and linux/amd64/linux/arm64 containers.
  Containers publish only on matching version tags; stable tags update `latest`.
  Main pushes and pull requests run validation without publishing.
  npm publishes `@tyxter/cli` then `tyxter-cli` with GitHub OIDC and provenance;
  both versions and the alias dependency must match. Stable tags use npm `latest`;
  other tags use `next`. Configure both npm trusted publishers for
  `tyxter/tyxter-cli`, workflow `publish-tyxter-cli.yml`, with publish permission.
  No npm token belongs in GitHub secrets. Existing npm versions are skipped on rerun.
  After npm and container publishing succeed, CI creates a GitHub release from the version's
  `CHANGELOG.md` section plus generated notes; reruns preserve existing releases.
  Non-stable tags create prereleases. A version without a changelog section fails
  `pnpm test` and the tag workflow.

- Refuse live keys for normal sandbox commands (`listen`, `checkpoint`,
  `doctor`, `tour`, `simulate inbound`, `events resend`). The only live-key
  exception is `listen prod`; it must stay finite and must clean up the
  production listen session on exit.
- Refuse a sign-in for the wrong environment like a wrong key. Its access token names it:
  `tyxter_at_live_` or `tyxter_at_sandbox_`.
- Tokens, codes, `state` and the PKCE verifier never go into argv, output, errors or the JSON of
  a login. The exceptions are `auth token` and the single-use `--code`.
- Print a command of this CLI only through `printedCommand`, with the target it is about. One
  written by hand can act on another sign-in and end it.
- Save a sign-in before the browser is told that it worked, and end the one it replaced after.
- Treat `status` output and `.env` as sensitive — they contain the local
  signing secret and the sandbox API key. Never paste either into issues,
  PRs, commit messages, or logs you share with the user verbatim. Redact
  per `ISSUE_GUIDELINES.md`.
- Do not commit `.env`, captured webhook payloads, phone numbers, or customer
  identifiers. Only `.env.example` belongs in git.
- `TYXTER_WEBHOOK_SECRET` is a *local* test secret shared between the
  listener and the customer app verifier; do not reuse production secrets.

## Before Opening A PR

Read `CONTRIBUTING.md` for the contributor checklist and `ISSUE_GUIDELINES.md`
for the redaction rules. Keep PRs focused; new commands or flags must update
`src/args.ts` help text, the README command list, and this file's repo map.
