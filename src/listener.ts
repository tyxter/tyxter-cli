import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import {
  endpointUrl,
  errorMessage,
  HttpStatusError,
  type FetchLike,
  readFailure,
  requestErrorCode,
} from './http.js';
import {
  EventEnvironmentSchema,
  ListenWebhookEventsResponseSchema,
  type ListenWebhookEventsResponse,
} from './schemas.js';
import { signWebhook } from './signature.js';

export const FORWARDED_WEBHOOK_HEADERS = {
  ID: 'tyxter-webhook-id',
  TIMESTAMP: 'tyxter-webhook-timestamp',
  SIGNATURE: 'tyxter-webhook-signature',
} as const;

const DEFAULT_FORWARD_TIMEOUT_MS = 30_000;

type ListenEvent = ListenWebhookEventsResponse['data'][number];

export type ForwardFailureKind =
  | 'http_status'
  | 'timeout'
  | 'connection_refused'
  | 'request_failed';

export interface ForwardFailure {
  readonly eventId: string;
  readonly eventType: string | null;
  readonly kind: ForwardFailureKind;
  /** The local app's HTTP status when it answered; null when no response arrived. */
  readonly statusCode: number | null;
  readonly message: string;
}

export interface ListenerOptions {
  readonly apiUrl: string;
  readonly apiKey: string;
  readonly cursor?: string;
  readonly eventType?: string;
  readonly eventTypes?: readonly string[];
  readonly listenSessionId?: string;
  readonly limit?: number;
  readonly waitMs?: number;
  readonly fetchFn?: FetchLike;
  readonly signal?: AbortSignal;
}

export interface ForwardingListenerOptions extends ListenerOptions {
  readonly forwardTo: string;
  readonly signingSecret: string;
  readonly now?: () => number;
  readonly shouldForward?: (event: ListenEvent) => boolean;
  /**
   * Receives each failed local forward, after which the page continues with its next event.
   * Without it, the first failed forward is thrown.
   */
  readonly onForwardFailure?: (failure: ForwardFailure) => void | Promise<void>;
  /**
   * Called before a page that holds production events is forwarded. `runListener` calls it
   * once per run: a sandbox key can start reading production while a listener is running.
   */
  readonly onProductionEvents?: () => void | Promise<void>;
}

export interface RunListenerOptions extends ForwardingListenerOptions {
  /** Maximum recent event ids retained in the final result; onBatch always receives every id. */
  readonly retainedEventIds?: number;
  readonly pollIntervalMs: number;
  readonly maxPollIntervalMs: number;
  readonly once: boolean;
  readonly signal?: AbortSignal;
  readonly onStart?: (details: { signingSecret: string; cursor: string | null }) => void | Promise<void>;
  readonly onRateLimited?: (details: { retryAfterMs: number }) => void | Promise<void>;
  readonly onBatch?: (details: {
    delivered: number;
    failed: number;
    eventIds: readonly string[];
    cursor: string | null;
    hasMore: boolean;
  }) => void | Promise<void>;
  readonly random?: () => number;
  readonly jitterRatio?: number;
  readonly sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
}

export interface PollResult {
  readonly delivered: number;
  readonly eventIds: readonly string[];
  readonly cursor: string | null;
  readonly hasMore: boolean;
  readonly nextPollAfterMs?: number;
}

export interface ListenerResult extends PollResult {
  /** Forwards that failed during the run; each one was passed to onForwardFailure. */
  readonly failed: number;
}

export interface ListenPage {
  readonly data: ListenWebhookEventsResponse['data'];
  readonly cursor: string | null;
  readonly hasMore: boolean;
  readonly nextPollAfterMs?: number;
}

export function createListenSigningSecret(): string {
  return `whsec_listen_${randomBytes(24).toString('base64url')}`;
}

export async function readListenPage(options: ListenerOptions): Promise<ListenPage> {
  const fetchFn = options.fetchFn ?? fetch;
  const url = endpointUrl(options.apiUrl, '/v1/webhook-events/listen');
  url.searchParams.set('limit', String(options.limit ?? 20));
  if (options.cursor) url.searchParams.set('cursor', options.cursor);
  if (options.eventType) url.searchParams.set('event_type', options.eventType);
  if (options.eventTypes && options.eventTypes.length > 0) {
    url.searchParams.set('event_types', options.eventTypes.join(','));
  }
  if (options.listenSessionId) {
    url.searchParams.set('listen_session_id', options.listenSessionId);
  }
  if (options.waitMs !== undefined) url.searchParams.set('wait_ms', String(options.waitMs));

  const response = await fetchFn(url, {
    signal: options.signal,
    headers: {
      authorization: `Bearer ${options.apiKey}`,
      accept: 'application/json',
    },
  });
  if (!response.ok) await readFailure(response, 'webhook event listen');

  const body = ListenWebhookEventsResponseSchema.parse(await response.json());
  return {
    data: body.data,
    cursor: body.next_cursor,
    hasMore: body.has_more,
    nextPollAfterMs: body.next_poll_after_ms,
  };
}

export async function pollOnce(options: ForwardingListenerOptions): Promise<PollResult> {
  const page = await readListenPage(options);
  const fetchFn = options.fetchFn ?? fetch;
  const eventIds: string[] = [];
  if (page.data.some(isProductionEvent)) await options.onProductionEvents?.();
  for (const event of page.data) {
    if (options.shouldForward && !options.shouldForward(event)) continue;
    try {
      await forwardEvent({
        eventId: event.id,
        payload: event.payload,
        forwardTo: options.forwardTo,
        signingSecret: options.signingSecret,
        fetchFn,
        signal: options.signal,
        now: options.now,
      });
    } catch (error) {
      // A stopping listener interrupts the forward; the page stays unsaved and replays later.
      if (!options.onForwardFailure || options.signal?.aborted) throw error;
      await options.onForwardFailure(describeForwardFailure(event, error));
      continue;
    }
    eventIds.push(event.id);
  }

  return {
    delivered: eventIds.length,
    eventIds,
    cursor: page.cursor,
    hasMore: page.hasMore,
    nextPollAfterMs: page.nextPollAfterMs,
  };
}

export async function runListener(options: RunListenerOptions): Promise<ListenerResult> {
  let cursor = options.cursor ?? null;
  let delivered = 0;
  let failed = 0;
  const forwardedEventIds: string[] = [];
  let hasMore = false;
  let nextPollAfterMs: number | undefined;
  let idleDelayMs = options.pollIntervalMs;
  let productionReported = false;
  await options.onStart?.({ signingSecret: options.signingSecret, cursor });

  do {
    if (options.signal?.aborted) break;
    let result: PollResult;
    let pageFailed = 0;
    try {
      // A failed forward is reported and skipped: the API returns one cursor per page, so
      // holding it would re-forward the page's accepted events and stall every later event.
      result = await pollOnce({
        ...options,
        cursor: cursor ?? undefined,
        onForwardFailure: async (failure) => {
          pageFailed += 1;
          await options.onForwardFailure?.(failure);
        },
        onProductionEvents: async () => {
          if (productionReported) return;
          productionReported = true;
          await options.onProductionEvents?.();
        },
      });
    } catch (error) {
      if (options.signal?.aborted && isAbortError(error)) break;
      if (isListenRateLimit(error)) {
        const retryAfterMs = error.retryAfterMs ?? idleDelayMs;
        await options.onRateLimited?.({ retryAfterMs });
        await sleepWithOptions(options, retryAfterMs);
        idleDelayMs = Math.min(options.maxPollIntervalMs, idleDelayMs * 2);
        continue;
      }
      throw error;
    }

    delivered += result.delivered;
    failed += pageFailed;
    forwardedEventIds.push(...result.eventIds);
    const retained = options.retainedEventIds ?? 1000;
    if (forwardedEventIds.length > retained) {
      forwardedEventIds.splice(0, forwardedEventIds.length - retained);
    }
    cursor = result.cursor ?? cursor;
    hasMore = result.hasMore;
    nextPollAfterMs = result.nextPollAfterMs;
    await options.onBatch?.({
      delivered: result.delivered,
      failed: pageFailed,
      eventIds: result.eventIds,
      cursor,
      hasMore,
    });

    if (options.once) break;
    if (!hasMore) {
      const activeDelayMs =
        result.delivered > 0
          ? Math.max(options.pollIntervalMs, result.nextPollAfterMs ?? 0)
          : Math.max(idleDelayMs, result.nextPollAfterMs ?? 0);
      await sleepWithOptions(options, Math.max(
        result.nextPollAfterMs ?? 0,
        withJitter(activeDelayMs, options),
      ));
      idleDelayMs =
        result.delivered > 0
          ? options.pollIntervalMs
          : Math.min(options.maxPollIntervalMs, idleDelayMs * 2);
    } else {
      idleDelayMs = options.pollIntervalMs;
    }
  } while (!options.signal?.aborted);

  return { delivered, failed, eventIds: forwardedEventIds, cursor, hasMore, nextPollAfterMs };
}

export async function forwardEvent(input: {
  eventId: string;
  payload: unknown;
  forwardTo: string;
  signingSecret: string;
  fetchFn: FetchLike;
  signal?: AbortSignal;
  timeoutMs?: number;
  now?: () => number;
}): Promise<void> {
  const rawBody = JSON.stringify(input.payload);
  const timestamp = String(Math.floor((input.now?.() ?? Date.now()) / 1000));
  const signature = signWebhook(input.signingSecret, timestamp, rawBody);
  // A per-forward controller instead of AbortSignal.any(): on Node 22, any() retains every
  // combined signal on the long-lived listener signal for the life of the process.
  const timeoutMs = input.timeoutMs ?? DEFAULT_FORWARD_TIMEOUT_MS;
  const controller = new AbortController();
  const abortForward = () => controller.abort(input.signal?.reason);
  const timeout = setTimeout(() => {
    controller.abort(
      new DOMException(`local webhook forward timed out after ${timeoutMs}ms`, 'TimeoutError'),
    );
  }, timeoutMs);
  if (input.signal?.aborted) abortForward();
  else input.signal?.addEventListener('abort', abortForward, { once: true });
  try {
    const response = await input.fetchFn(input.forwardTo, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        [FORWARDED_WEBHOOK_HEADERS.ID]: input.eventId,
        [FORWARDED_WEBHOOK_HEADERS.TIMESTAMP]: timestamp,
        [FORWARDED_WEBHOOK_HEADERS.SIGNATURE]: signature,
      },
      body: rawBody,
    });
    if (!response.ok) await readFailure(response, 'local webhook forward');
    await response.body?.cancel();
  } finally {
    clearTimeout(timeout);
    input.signal?.removeEventListener('abort', abortForward);
  }
}

function isProductionEvent(event: ListenEvent): boolean {
  const envelope = EventEnvironmentSchema.safeParse(event.payload);
  return envelope.success && envelope.data.environment === 'production';
}

function describeForwardFailure(event: ListenEvent, error: unknown): ForwardFailure {
  const failure = {
    eventId: event.id,
    eventType: event.type ?? null,
    message: errorMessage(error),
  };
  if (error instanceof HttpStatusError) {
    return { ...failure, kind: 'http_status', statusCode: error.status };
  }
  if (error instanceof DOMException && error.name === 'TimeoutError') {
    return { ...failure, kind: 'timeout', statusCode: null };
  }
  if (requestErrorCode(error) === 'ECONNREFUSED') {
    return { ...failure, kind: 'connection_refused', statusCode: null };
  }
  return { ...failure, kind: 'request_failed', statusCode: null };
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

function isListenRateLimit(error: unknown): error is HttpStatusError {
  return (
    error instanceof HttpStatusError &&
    error.status === 429 &&
    error.action === 'webhook event listen'
  );
}

function sleepWithOptions(options: RunListenerOptions, ms: number): Promise<void> {
  return (options.sleep ?? sleep)(Math.max(0, Math.ceil(ms)), options.signal);
}

function withJitter(ms: number, options: RunListenerOptions): number {
  const ratio = options.jitterRatio ?? 0.2;
  if (ratio <= 0 || ms <= 0) return ms;
  const random = options.random ?? Math.random;
  const factor = 1 + (random() * 2 - 1) * ratio;
  return Math.max(0, ms * factor);
}

async function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    if (!signal?.aborted) throw error;
  }
}
