#!/usr/bin/env node

import { readFileSync } from 'node:fs';

import { DEFAULT_API_URL, parseCli, helpText } from './args.js';
import { formatAuthStatus, logout, printableToken, readAuthStatus } from './auth.js';
import { checkpointListenCursor } from './checkpoint.js';
import { shellWord } from './command.js';
import { type ApiAccess, credentialName, resolveAccess } from './credentials.js';
import { runDoctor } from './doctor.js';
import { resendListenEvent } from './events.js';
import { HttpStatusError, printable } from './http.js';
import {
  createWebhookListenSession,
  disableWebhookListenSession,
} from './listen-session.js';
import { type ForwardFailure, runListener } from './listener.js';
import { completeLogin, runBackgroundLogin, runLogin } from './login.js';
import { tailWebhookLogs } from './logs.js';
import type { WebhookEventLog } from './schemas.js';
import { simulateInboundMessage } from './simulate.js';
import { readStatus } from './status.js';
import { DEFAULT_STATE_DIR, resolveListenerState, writeListenerState } from './state.js';
import { runTour } from './tour.js';

async function main(): Promise<void> {
  try {
    const command = parseCli(process.argv.slice(2), process.env);
    if (command.kind === 'version') {
      const metadata = JSON.parse(
        readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
      ) as { version: string };
      console.log(metadata.version);
      return;
    }
    if (command.kind === 'help') {
      console.log(helpText());
      return;
    }

    if (command.kind === 'login') return await runLogin(command.options);
    if (command.kind === 'login-background') {
      return await runBackgroundLogin(command.options, command.id);
    }
    if (command.kind === 'login-complete') return await completeLogin(command.options);

    if (command.kind === 'logout') {
      const { environment } = command;
      const result = await logout(environment);
      if (!result.signedIn) {
        console.log(`There is no ${environment} sign-in on this computer.`);
        return;
      }
      console.log(`Signed out: the ${environment} sign-in was removed from this computer.`);
      if (result.revokeError) {
        console.error(
          `It could not be ended on the server (${result.revokeError}). Revoke it on the API keys page of the dashboard.`,
        );
      }
      return;
    }

    if (command.kind === 'auth-status') {
      const { json, ...options } = command.options;
      const status = await readAuthStatus(options);
      console.log(json ? compactJson(status) : formatAuthStatus(status));
      process.exitCode = status.ok ? 0 : 1;
      return;
    }

    if (command.kind === 'auth-token') {
      console.log(await printableToken(command.environment));
      return;
    }

    if (command.kind === 'print-secret') {
      const state = await resolveListenerState({
        stateDir: command.options.stateDir,
        signingSecret: command.options.signingSecret,
      });
      console.log(state.signingSecret);
      return;
    }

    if (command.kind === 'listen-production') {
      const {
        stateDir,
        json,
        signingSecret: explicitSigningSecret,
        ttlSeconds,
        reason,
        ...commandOptions
      } = command.options;
      const access = await resolveAccess(commandOptions, 'production');
      assertProduction(access);
      const listenOptions = { ...commandOptions, ...access };
      const listenerState = await resolveListenerState({
        stateDir,
        signingSecret: explicitSigningSecret,
      });
      let session:
        | Awaited<ReturnType<typeof createWebhookListenSession>>
        | undefined;
      let primaryError: unknown;
      const controller = new AbortController();
      const removeSignalHandlers = bindAbortSignals(controller);
      const deadlineMs = Date.now() + ttlSeconds * 1000;

      try {
        session = await createWebhookListenSession({
          apiUrl: listenOptions.apiUrl,
          apiKey: listenOptions.apiKey,
          fetchFn: listenOptions.fetchFn,
          ttlSeconds,
          reason,
          signal: controller.signal,
          deadlineMs,
          onRateLimited: ({ retryAfterMs }) => {
            console.error(`Production listen session create rate limited; waiting ${retryAfterMs}ms before retrying`);
          },
        });
        if (json) {
          console.log(
            compactJson({
              object: 'tyxter_cli_listen_session',
              action: 'created',
              listen_session_id: session.id,
              expires_at: session.expires_at,
              trace_id: session.trace_id,
            }),
          );
        } else {
          console.log(`Opened production listen session ${session.id}`);
          console.log(`Expires at: ${session.expires_at}`);
          console.log(`Forwarding production webhooks to ${listenOptions.forwardTo}`);
          console.log(`State directory: ${stateDir}`);
          console.log(`Local signing secret: ${listenerState.signingSecret}`);
        }

        const expiresInMs = Math.min(
          Math.max(0, deadlineMs - Date.now()),
          Math.max(0, Date.parse(session.expires_at) - Date.now()),
        );
        if (expiresInMs === 0) controller.abort();
        const expiryTimer = setTimeout(() => controller.abort(), expiresInMs);
        expiryTimer.unref();
        try {
          const result = await runListener({
            ...listenOptions,
            signingSecret: listenerState.signingSecret,
            cursor: listenOptions.cursor,
            listenSessionId: session.id,
            signal: controller.signal,
            onStart: ({ signingSecret, cursor }) => {
              if (json) {
                console.log(
                  compactJson({
                    object: 'tyxter_cli_listen_start',
                    environment: 'production',
                    forward_to: listenOptions.forwardTo,
                    listen_session_id: session?.id,
                    expires_at: session?.expires_at,
                    signing_secret: signingSecret,
                    cursor,
                  }),
                );
                return;
              }
              if (cursor) console.log(`Starting after cursor: ${cursor}`);
              console.log('The session will be disabled when the command exits.');
            },
            onRateLimited: ({ retryAfterMs }) => {
              if (json) {
                console.log(
                  compactJson({
                    object: 'tyxter_cli_listen_rate_limited',
                    retry_after_ms: retryAfterMs,
                  }),
                );
                return;
              }
              console.log(`Listen rate limited; retrying after ${retryAfterMs}ms`);
            },
            // events resend refuses live keys, so production failures carry no replay command.
            onForwardFailure: (failure) => printForwardFailure(failure, json, null),
            onBatch: ({ delivered, failed, eventIds, cursor, hasMore }) => {
              if (json) {
                console.log(
                  compactJson({
                    object: 'tyxter_cli_listen_batch',
                    environment: 'production',
                    listen_session_id: session?.id,
                    delivered,
                    event_ids: eventIds,
                    cursor,
                    has_more: hasMore,
                  }),
                );
                return;
              }
              if (delivered > 0) {
                const ids = eventIds.length > 0 ? `; event_ids=${eventIds.join(',')}` : '';
                console.log(
                  `Forwarded ${delivered} event${delivered === 1 ? '' : 's'}; cursor=${cursor ?? ''}${ids}`,
                );
              } else if (!hasMore && failed === 0) {
                console.log('No new events.');
              }
            },
          });
          if (listenOptions.once && result.failed > 0) process.exitCode = 1;
        } finally {
          clearTimeout(expiryTimer);
        }
      } catch (error) {
        if (controller.signal.aborted && error instanceof Error && error.name === 'AbortError') return;
        primaryError = error;
        throw error;
      } finally {
        try {
          if (session) {
            try {
              const disabled = await disableWebhookListenSession({
                apiUrl: listenOptions.apiUrl,
                apiKey: listenOptions.apiKey,
                fetchFn: listenOptions.fetchFn,
                listenSessionId: session.id,
              });
              if (json) {
                console.log(
                  compactJson({
                    object: 'tyxter_cli_listen_session',
                    action: 'disabled',
                    listen_session_id: disabled.id,
                    status: disabled.status,
                    disabled_at: disabled.disabled_at,
                  }),
                );
              } else {
                console.log(`Disabled production listen session ${disabled.id}`);
              }
            } catch (cleanupError) {
              if (!primaryError) throw cleanupError;
              printCleanupWarning(cleanupError, json, session.id);
            }
          }
        } finally {
          removeSignalHandlers();
        }
      }
      return;
    }

    if (command.kind === 'listen') {
      const {
        stateDir,
        json,
        signingSecret: explicitSigningSecret,
        fromNow,
        ...commandOptions
      } = command.options;
      const access = await sandboxAccess(commandOptions, 'tyxter listen');
      const listenOptions = { ...commandOptions, ...access };
      const listenerState = await resolveListenerState({
        stateDir,
        signingSecret: explicitSigningSecret,
        cursor: listenOptions.cursor,
      });
      let startCursor = listenerState.cursor;
      if (fromNow) {
        const checkpoint = await checkpointListenCursor({
          apiUrl: listenOptions.apiUrl,
          apiKey: listenOptions.apiKey,
          fetchFn: listenOptions.fetchFn,
          cursor: startCursor ?? undefined,
          eventType: listenOptions.eventType,
          eventTypes: listenOptions.eventTypes,
          limit: listenOptions.limit,
        });
        startCursor = checkpoint.cursor ?? startCursor;
        await writeListenerState(stateDir, {
          signingSecret: listenerState.signingSecret,
          cursor: startCursor,
          updatedAt: new Date().toISOString(),
        });
        if (json) {
          console.log(compactJson({
            object: 'tyxter_cli_listen_checkpoint',
            skipped: checkpoint.skipped,
            cursor: startCursor,
          }));
        } else {
          console.log(
            `Checkpointed ${checkpoint.skipped} existing event${checkpoint.skipped === 1 ? '' : 's'}; cursor=${startCursor ?? ''}`,
          );
        }
      }
      const controller = new AbortController();
      process.once('SIGINT', () => controller.abort());
      process.once('SIGTERM', () => controller.abort());
      const result = await runListener({
        ...listenOptions,
        signingSecret: listenerState.signingSecret,
        cursor: startCursor ?? undefined,
        signal: controller.signal,
        onStart: ({ signingSecret, cursor }) => {
          if (json) {
            console.log(
              compactJson({
                object: 'tyxter_cli_listen_start',
                forward_to: listenOptions.forwardTo,
                state_dir: stateDir,
                signing_secret: signingSecret,
                cursor,
              }),
            );
            return;
          }
          console.log(`Forwarding webhooks to ${listenOptions.forwardTo}`);
          console.log(`State directory: ${stateDir}`);
          console.log(`Local signing secret: ${signingSecret}`);
          if (cursor) console.log(`Starting after cursor: ${cursor}`);
        },
        onRateLimited: ({ retryAfterMs }) => {
          if (json) {
            console.log(
              compactJson({
                object: 'tyxter_cli_listen_rate_limited',
                retry_after_ms: retryAfterMs,
              }),
            );
            return;
          }
          console.log(`Listen rate limited; retrying after ${retryAfterMs}ms`);
        },
        onProductionEvents: () => printProductionEvents(listenOptions, json),
        onForwardFailure: (failure) => {
          printForwardFailure(failure, json, resendCommand({
            eventId: failure.eventId,
            forwardTo: listenOptions.forwardTo,
            apiUrl: listenOptions.apiUrl,
            stateDir,
          }));
        },
        onBatch: async ({ delivered, failed, eventIds, cursor, hasMore }) => {
          await writeListenerState(stateDir, {
            signingSecret: listenerState.signingSecret,
            cursor,
            updatedAt: new Date().toISOString(),
          });
          if (json) {
            console.log(
              compactJson({
                object: 'tyxter_cli_listen_batch',
                delivered,
                event_ids: eventIds,
                cursor,
                has_more: hasMore,
              }),
            );
            return;
          }
          if (delivered > 0) {
            const ids = eventIds.length > 0 ? `; event_ids=${eventIds.join(',')}` : '';
            console.log(
              `Forwarded ${delivered} event${delivered === 1 ? '' : 's'}; cursor=${cursor ?? ''}${ids}`,
            );
          } else if (!hasMore && failed === 0) {
            console.log('No new events.');
          }
        },
      });
      // A finite run reports through its exit code; a long-running one reports each failure.
      if (listenOptions.once && result.failed > 0) process.exitCode = 1;
      return;
    }

    if (command.kind === 'checkpoint') {
      const { stateDir, json, signingSecret: explicitSigningSecret, ...checkpointOptions } =
        command.options;
      const access = await sandboxAccess(checkpointOptions, 'tyxter checkpoint');
      const listenerState = await resolveListenerState({
        stateDir,
        signingSecret: explicitSigningSecret,
        cursor: checkpointOptions.cursor,
      });
      const result = await checkpointListenCursor({
        ...checkpointOptions,
        ...access,
        cursor: listenerState.cursor ?? undefined,
      });
      await writeListenerState(stateDir, {
        signingSecret: listenerState.signingSecret,
        cursor: result.cursor ?? listenerState.cursor,
        updatedAt: new Date().toISOString(),
      });
      printJson(
        {
          object: 'tyxter_cli_checkpoint',
          state_dir: stateDir,
          skipped: result.skipped,
          pages: result.pages,
          cursor: result.cursor ?? listenerState.cursor,
        },
        json,
      );
      return;
    }

    if (command.kind === 'doctor') {
      const access = await sandboxAccess(command.options, 'tyxter doctor');
      const result = await runDoctor({ ...command.options, ...access });
      printJson(result, command.options.json);
      process.exitCode = result.ok ? 0 : 1;
      return;
    }

    if (command.kind === 'status') {
      printJson(await readStatus(command.options), command.options.json);
      return;
    }

    if (command.kind === 'events-resend') {
      const { stateDir, json, signingSecret: explicitSigningSecret, ...resendOptions } =
        command.options;
      const access = await sandboxAccess(resendOptions, 'tyxter events resend');
      const listenerState = await resolveListenerState({
        stateDir,
        signingSecret: explicitSigningSecret,
      });
      const result = await resendListenEvent({
        ...resendOptions,
        ...access,
        signingSecret: listenerState.signingSecret,
      });
      if (json) {
        console.log(compactJson(result));
      } else {
        console.log(
          `Forwarded ${result.type} event ${result.event_id} to ${result.forward_to}`,
        );
      }
      return;
    }

    if (command.kind === 'logs-tail') {
      const { json, ...commandOptions } = command.options;
      const access = await resolveAccess(commandOptions, 'sandbox');
      const tailOptions = { ...commandOptions, ...access };
      const controller = new AbortController();
      process.once('SIGINT', () => controller.abort());
      process.once('SIGTERM', () => controller.abort());
      if (!json) console.log(`Tailing webhook events from ${tailOptions.apiUrl}`);
      await tailWebhookLogs({
        ...tailOptions,
        signal: controller.signal,
        onEvent: (event) => {
          console.log(json ? compactJson(event) : formatWebhookEvent(event));
        },
      });
      return;
    }

    if (command.kind === 'tour') {
      const access = await sandboxAccess(command.options, 'tyxter tour');
      const state = await resolveListenerState({
        stateDir: command.options.stateDir,
        signingSecret: command.options.signingSecret,
      });
      if (!command.options.json) {
        console.log(`Running tour against ${access.apiUrl}`);
        console.log(`Forwarding webhooks to ${command.options.forwardTo}`);
        console.log(`Local signing secret: ${state.signingSecret}`);
      }
      const result = await runTour({
        ...command.options,
        ...access,
        signingSecret: state.signingSecret,
        onStep: command.options.json ? undefined : (message) => console.log(`tour: ${message}`),
      });
      printJson(
        {
          object: 'tyxter_cli_tour',
          message_id: result.simulated.id,
          trace_id: result.simulated.trace_id,
          forwarded: result.listen.delivered,
          event_ids: result.listen.eventIds,
          next_cursor: result.listen.cursor,
          listen_attempts: result.attempts,
        },
        command.options.json,
      );
      return;
    }

    const access = await sandboxAccess(command.options, 'tyxter simulate inbound');
    const result = await simulateInboundMessage({ ...command.options, ...access });
    printJson(result, command.options.json);
  } catch (error) {
    process.exitCode = 1;
    if (error instanceof HttpStatusError) {
      console.error(error.message);
      if (error.body) console.error(error.body.split('\n').map(printable).join('\n'));
      return;
    }
    console.error(error instanceof Error ? error.message : String(error));
  }
}

function printJson(value: unknown, compact: boolean): void {
  console.log(compact ? compactJson(value) : JSON.stringify(value, null, 2));
}

function compactJson(value: unknown): string {
  return JSON.stringify(value);
}

function assertProduction(access: ApiAccess): void {
  if (access.environment === 'production') return;
  throw new Error(
    access.profile === undefined
      ? 'tyxter listen prod requires a production API key (tx_live_...). Use tyxter listen for sandbox keys.'
      : `tyxter listen prod requires a production sign-in, and TYXTER_PROFILE selects "${access.profile}", which holds a sandbox one. Unset TYXTER_PROFILE, or use tyxter listen.`,
  );
}

async function sandboxAccess(
  options: Parameters<typeof resolveAccess>[0],
  commandName: string,
): Promise<ApiAccess> {
  const access = await resolveAccess(options, 'sandbox');
  if (access.environment === 'sandbox') return access;
  throw new Error(
    access.profile === undefined
      ? `${commandName} only supports sandbox API keys. Use tyxter listen prod for a short-lived production listen session.`
      : `${commandName} only supports a sandbox sign-in, and TYXTER_PROFILE selects "${access.profile}", which holds a production one. Unset TYXTER_PROFILE, or use tyxter listen prod for a short-lived production listen session.`,
  );
}

function bindAbortSignals(controller: AbortController): () => void {
  const abort = () => controller.abort();
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  return () => {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  };
}

function printCleanupWarning(error: unknown, json: boolean, listenSessionId: string): void {
  const message = error instanceof Error ? error.message : String(error);
  if (json) {
    console.error(
      compactJson({
        object: 'tyxter_cli_listen_session_cleanup_failed',
        listen_session_id: listenSessionId,
        error: message,
      }),
    );
    return;
  }
  console.error(`Could not disable production listen session ${listenSessionId}: ${message}`);
}

/** Goes to stderr, so stdout keeps only the listener's own lines. */
function printProductionEvents(
  options: { readonly forwardTo: string; readonly profile?: string },
  json: boolean,
): void {
  const { forwardTo } = options;
  if (json) {
    console.error(
      compactJson({ object: 'tyxter_cli_listen_production_events', forward_to: forwardTo }),
    );
    return;
  }
  console.error(
    `This sandbox ${credentialName(options)} reads your production environment: real events, customer messages included, are forwarded to ${forwardTo}`,
  );
}

function printForwardFailure(
  failure: ForwardFailure,
  json: boolean,
  replayCommand: string | null,
): void {
  if (json) {
    console.error(
      compactJson({
        object: 'tyxter_cli_listen_forward_failed',
        event_id: failure.eventId,
        event_type: failure.eventType,
        failure: failure.kind,
        status_code: failure.statusCode,
        error: failure.message,
        replay_command: replayCommand,
      }),
    );
    return;
  }
  const reason =
    failure.kind === 'http_status'
      ? `HTTP ${failure.statusCode}`
      : `${FORWARD_FAILURE_LABELS[failure.kind]} (${failure.message})`;
  const replay = replayCommand ? `; replay with: ${replayCommand}` : '';
  console.error(
    `Forward failed for event ${failure.eventId} (${failure.eventType ?? 'unknown type'}): ${reason}${replay}`,
  );
}

const FORWARD_FAILURE_LABELS: Record<Exclude<ForwardFailure['kind'], 'http_status'>, string> = {
  timeout: 'timeout',
  connection_refused: 'connection refused',
  request_failed: 'request failed',
};

function resendCommand(input: {
  eventId: string;
  forwardTo: string;
  apiUrl: string;
  stateDir: string;
}): string {
  const args = ['tyxter', 'events', 'resend', input.eventId, '--forward-to', input.forwardTo];
  if (input.apiUrl !== DEFAULT_API_URL) args.push('--api-url', input.apiUrl);
  if (input.stateDir !== DEFAULT_STATE_DIR) args.push('--state-dir', input.stateDir);
  return args.map((word) => shellWord(word)).join(' ');
}

function formatWebhookEvent(event: WebhookEventLog): string {
  const attempt = event.attempts[event.attempts.length - 1];
  const status = attempt?.status_code ? `${event.status}/${attempt.status_code}` : event.status;
  return `${event.created_at} ${event.id} ${event.type} ${status} trace=${event.trace_id}`;
}

await main();
