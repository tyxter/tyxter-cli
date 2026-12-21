---
name: test-sandbox-webhooks
description: Set up and run Tyxter sandbox webhook tests against a customer app using the published @tyxter/cli npm package or Docker. Use when a user asks Codex or Claude Code to test a Tyxter webhook integration, validate local sandbox webhooks, run the CLI listener against their app, create reusable sandbox webhook smoke tests, or debug the CLI + app combo.
---

# Test Sandbox Webhooks

Use Tyxter CLI as the customer would: a sandbox API key,
a local app webhook URL, and signed forwarded events. Do not ask the user to
register a normal dashboard webhook endpoint for this local sandbox flow.

## Safety Rules

- Use sandbox keys only. Stop if the key starts with `tx_live_`.
- Never commit API keys, webhook secrets, dashboard cookies, or received payloads.
- Prefer env files named like `.env.tyxter-cli`; add only `.example` files to git.
- Treat `TYXTER_WEBHOOK_SECRET` as a local test secret shared by the listener and the app verifier.
- Never point a Quick Tunnel endpoint at production data: create it with a sandbox key only.
- A sandbox key may read production: every one does from January 19, 2027 (12:00 UTC), and
  some do earlier. The listener says so on stderr before it forwards the first production
  event, and step 6 shows it too. What arrives is then customer data: report event ids and
  trace ids, never names, phone numbers or message text.

## Workflow

1. Identify the app under test.
   - Find the dev command, package manager, port, and webhook route.
   - Find the webhook secret env var, raw-body handling, and event-type dispatch.
   - If any of these cannot be inferred safely, ask one concise question.

2. Choose the listener mode.
   - Prefer npm with Node 22.12+: `npx @tyxter/cli --help`. No Docker, pnpm,
     or source checkout is needed. Read the key from `TYXTER_API_KEY` in the
     environment; keep its value out of command history.
   - In npm mode use `http://localhost:<port><path>` for forwarding. Start
     `npx @tyxter/cli listen --from-now --events message.received --forward-to <url>` after step 3,
     then run `npx @tyxter/cli doctor --forward-to <url>` and
     `npx @tyxter/cli status` from the same working directory. Run step 6 with
     `npx @tyxter/cli simulate inbound` and the same event arguments. Capture
     listener output for step 7. Use `tour` if checkpointing belongs in the proof.
     Reuse `.tyxter-cli/` (or `TYXTER_CLI_STATE_DIR`) across commands and keep
     it ignored by git. Steps 4 and 5 below show the Docker alternative.
   - Pull image: use `ghcr.io/tyxter/tyxter-cli:latest`.
   - Build source: use `compose.yaml` from the Tyxter CLI repo.
   - If the customer app repo has no compose file and the user wants reusable setup, run the
     bundled script from this skill's `scripts/` directory:

     ```bash
     python /path/to/test-sandbox-webhooks/scripts/write_listener_compose.py \
       --app-port 3000 \
       --webhook-path /webhooks/tyxter
     ```

     Then copy `.env.tyxter-cli.example` to `.env.tyxter-cli` and set the sandbox key.
   - Real delivery, only when the user wants Tyxter's delivery path tested (the
     endpoint's own signing secret, retries, delivery attempts) rather than
     only their handler: follow the CLI README section "Test Real Delivery With
     A Quick Tunnel".
     - Only for a key that still simulates messages. If the create below answers a `dry_run`
       object with no `signing_secret`, stop here and use listener mode.
     - Run `cloudflared tunnel --url http://localhost:<port> --output json` and
       take the URL matching `https://[a-z0-9-]+\.trycloudflare\.com` from the
       log `message`. Wait for a `Registered tunnel connection` line.
     - Create the endpoint with `POST /v1/webhook-endpoints` and an
       `Idempotency-Key`. Give the app the returned `signing_secret` (64 hex
       characters, used as-is) and restart or reload it before firing an event.
     - Stop the listener for this run so each event arrives once, and skip
       steps 3 to 5: the local secret, the listener, `status` and `doctor` belong
       to listener mode. Fire the event with step 6's `simulate inbound`, then
       read the delivery with `logs tail --events message.received --last 5`
       under a timeout, since it follows until stopped.
     - Delete the endpoint with `DELETE /v1/webhook-endpoints/<id>` before you
       finish, including after a failure: a leftover endpoint retries a dead
       URL until Tyxter disables it and notifies the account.

3. Start the app with a known local signing secret.
   - Prefer `TYXTER_WEBHOOK_SECRET=whsec_local_tyxtest` for repeatable tests.
   - The listener and app must use the same value.
   - For a Docker listener calling a host app, set:
     `TYXTER_WEBHOOK_FORWARD_URL=http://host.docker.internal:<port><path>`.

4. Start the listener.

   ```bash
   docker compose up -d --build
   ```

   For a generated app compose file:

   ```bash
   docker compose -f compose.tyxter-cli.yaml --env-file .env.tyxter-cli up -d
   ```

5. Run preflight checks.

   ```bash
   docker compose run --rm tyxter-cli status
   docker compose run --rm tyxter-cli doctor
   ```

   If `doctor` fails only because the app rejects the diagnostic event type,
   note that clearly and continue with a real sandbox event.

6. Fire a webhook. Try a simulated message first:

   ```bash
   docker compose run --rm tyxter-cli simulate inbound \
     --from +5511988887777 \
     --to +15557650000 \
     --body "Tyxter sandbox webhook smoke"
   ```

   Use `tour` instead when you need to checkpoint old events before creating
   the test event.

   If the command answers `dry_run_unsupported`, the key reads production and nothing can be
   simulated. Get a real message instead:

   - Find the connected number with the same key. You need one whose `status` is `active`:

     ```bash
     curl -sS "${TYXTER_API_URL:-https://api.tyxter.com}/v1/phone-numbers" \
       -H "Authorization: Bearer $TYXTER_API_KEY"
     ```

     If there is none, give the person https://tyxter.com/connect-whatsapp, say that
     connecting a WhatsApp number is the one step you cannot do for them, and wait.
   - If the listener runs without `--events message.received`, restart it with that filter and
     `--from-now`.
   - Ask the person to send one WhatsApp message from their own phone to that number, with a
     short text you choose, such as `tyxter test 4821`. Search what the app stored for that
     text and print only the ids of the match. Other customers can write to the same number:
     never print or read out the rest.
   - Say in the same request that the app will also store what other customers write while the
     test runs. Stop the listener as soon as the person's message has arrived.
   - Do not send a message to yourself through the API. Do not switch to a `tx_live_` key,
     even though the API's answer names one: simulation refuses those too.

7. Verify evidence from both sides.
   - CLI listener: `docker compose logs --tail=80 tyxter-cli`.
   - App: route logs, test assertion, database row, queue job, or UI state.
   - Correlate by `message_id`, `trace_id`, and webhook id.
   - Confirm the app returned `2xx` only after signature verification and durable handling.

8. Make it reusable when asked to "set up tests".
   - Add a script such as `scripts/tyxter-sandbox-webhook-smoke`.
   - Add a package script or CI job only if the repo already uses that pattern.
   - Keep required env vars explicit: `TYXTER_API_KEY`, `TYXTER_WEBHOOK_FORWARD_URL`, `TYXTER_WEBHOOK_SECRET`.
   - Do not bake customer-specific phone numbers, API keys, or secrets into committed files.

## Completion Criteria

- The app is running and reachable by the listener process.
- `status` prints a persisted local signing secret and cursor.
- `doctor` passes, or any diagnostic-only failure is explained and a real event succeeds.
- A simulated event, or the person's real message when the key reads production, is forwarded to the app.
- The final report includes exact commands run, event identifiers, verification evidence, and any files changed.
- In real-delivery mode the `status` and `doctor` criteria do not apply. Instead, the app
  verified a delivery signed with the endpoint's `signing_secret`, and the endpoint is
  deleted; the report gives its id.
