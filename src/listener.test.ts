import { createServer } from 'node:net';

import { describe, expect, it, vi } from 'vitest';

import { FORWARDED_WEBHOOK_HEADERS, forwardEvent, pollOnce, runListener } from './listener.js';
import type { FetchLike } from './http.js';
import { verifyWebhookSignature } from './signature.js';

describe('webhook listener', () => {
  it('releases abort handlers after completed idle sleeps', async () => {
    const { getEventListeners } = await import('node:events');
    const controller = new AbortController();
    let calls = 0;
    await runListener({
      apiUrl: 'http://api.test', apiKey: 'tx_sandbox_test', forwardTo: 'http://local.test',
      signingSecret: 'whsec_test', pollIntervalMs: 1, maxPollIntervalMs: 1,
      once: false, signal: controller.signal, jitterRatio: 0,
      fetchFn: async () => {
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
        if (++calls === 15) controller.abort();
        return Response.json(listenResponse([], { cursor: null }));
      },
    });
    expect(calls).toBe(15);
  });

  it('bounds retained result ids while reporting every batch', async () => {
    const controller = new AbortController();
    const batches: string[] = [];
    let polls = 0;
    const result = await runListener({
      apiUrl: 'http://api.test', apiKey: 'tx_sandbox_test', forwardTo: 'http://local.test',
      signingSecret: 'whsec_test', pollIntervalMs: 1, maxPollIntervalMs: 1,
      once: false, signal: controller.signal, retainedEventIds: 2,
      fetchFn: async (input) => String(input).startsWith('http://api.test')
        ? Response.json(listenResponse([{ id: `event_${++polls}`, payload: {} }], { cursor: `cur_${polls}`, hasMore: true }))
        : new Response('ok'),
      onBatch: ({ eventIds }) => {
        batches.push(...eventIds);
        if (batches.length === 4) controller.abort();
      },
    });
    expect(result.delivered).toBe(4);
    expect(batches).toHaveLength(4);
    expect(result.eventIds).toEqual(['event_3', 'event_4']);
  });

  it('reports production events once, before the first one is forwarded', async () => {
    const steps: string[] = [];
    const controller = new AbortController();
    const environments = ['sandbox', 'production', 'production'];
    await runListener({
      apiUrl: 'http://api.test', apiKey: 'tx_sandbox_test', forwardTo: 'http://local.test',
      signingSecret: 'whsec_test', pollIntervalMs: 1, maxPollIntervalMs: 1,
      once: false, signal: controller.signal,
      fetchFn: async (input) => {
        if (!String(input).startsWith('http://api.test')) return new Response('ok');
        const environment = environments.shift();
        return Response.json(listenResponse(
          [{ id: `event_${environment}`, payload: { environment } }],
          { cursor: 'cur_test', hasMore: true },
        ));
      },
      onProductionEvents: () => { steps.push('production reported'); },
      onBatch: ({ eventIds }) => {
        steps.push(...eventIds);
        if (environments.length === 0) controller.abort();
      },
    });
    expect(steps).toEqual([
      'event_sandbox', 'production reported', 'event_production', 'event_production',
    ]);
  });

  it('polls the sandbox listen endpoint and forwards the webhook payload with Tyxter signature headers', async () => {
    let listenUrl = '';
    let authorization = '';
    let forwardedBody = '';
    const forwardedHeaders = new Headers();

    const fetchFn: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.startsWith('http://api.test/')) {
        listenUrl = url;
        authorization = new Headers(init?.headers).get('authorization') ?? '';
        return Response.json({
          object: 'webhook_event_listen',
          data: [
            {
              id: 'whev_123',
              object: 'webhook_event',
              endpoint_id: null,
              type: 'message.received',
              source_type: 'message',
              source_id: 'msg_123',
              payload: {
                id: 'evt_123',
                type: 'message.received',
                data: {
                  message_id: 'msg_123',
                  content: {
                    type: 'text',
                    text: { body: 'hello' },
                  },
                },
              },
              status: 'pending',
              trace_id: 'trc_123',
              created_at: '2026-05-09T12:00:00.000Z',
              attempts: [],
            },
          ],
          has_more: false,
          next_cursor: 'cur_123',
          next_poll_after_ms: 1000,
        });
      }

      forwardedBody = String(init?.body ?? '');
      new Headers(init?.headers).forEach((value, key) => forwardedHeaders.set(key, value));
      return Response.json({ ok: true });
    };

    const result = await pollOnce({
      apiUrl: 'http://api.test',
      apiKey: 'tx_sandbox_test',
      forwardTo: 'http://127.0.0.1:4242/webhooks/tyxter',
      signingSecret: 'whsec_test',
      limit: 1,
      waitMs: 25_000,
      now: () => 1_779_444_000_000,
      fetchFn,
    });

    expect(result).toEqual({
      delivered: 1,
      eventIds: ['whev_123'],
      cursor: 'cur_123',
      hasMore: false,
      nextPollAfterMs: 1000,
    });
    expect(listenUrl).toBe('http://api.test/v1/webhook-events/listen?limit=1&wait_ms=25000');
    expect(authorization).toBe('Bearer tx_sandbox_test');
    expect(forwardedBody).toBe(
      JSON.stringify({
        id: 'evt_123',
        type: 'message.received',
        data: {
          message_id: 'msg_123',
          content: {
            type: 'text',
            text: { body: 'hello' },
          },
        },
      }),
    );

    const timestamp = forwardedHeaders.get(FORWARDED_WEBHOOK_HEADERS.TIMESTAMP) ?? '';
    const signature = forwardedHeaders.get(FORWARDED_WEBHOOK_HEADERS.SIGNATURE) ?? '';
    expect(forwardedHeaders.get(FORWARDED_WEBHOOK_HEADERS.ID)).toBe('whev_123');
    expect(timestamp).toBe('1779444000');
    expect(
      verifyWebhookSignature({
        secret: 'whsec_test',
        timestamp,
        rawBody: forwardedBody,
        signature,
        toleranceSeconds: Number.MAX_SAFE_INTEGER,
      }),
    ).toBe(true);
  });

  it('sends multi-event filters with event_types', async () => {
    let listenUrl = '';
    const fetchFn: FetchLike = async (input) => {
      listenUrl = String(input);
      return Response.json(listenResponse([], { cursor: null }));
    };

    await pollOnce({
      apiUrl: 'http://api.test',
      apiKey: 'tx_sandbox_test',
      forwardTo: 'http://127.0.0.1:4242/webhooks/tyxter',
      signingSecret: 'whsec_test',
      eventTypes: ['message.received', 'message.delivered'],
      fetchFn,
    });

    expect(listenUrl).toBe(
      'http://api.test/v1/webhook-events/listen?limit=20&event_types=message.received%2Cmessage.delivered',
    );
  });

  it('passes production listen session ids to the listen endpoint', async () => {
    let listenUrl = '';
    const fetchFn: FetchLike = async (input) => {
      listenUrl = String(input);
      return Response.json(listenResponse([], { cursor: null }));
    };

    await pollOnce({
      apiUrl: 'http://api.test',
      apiKey: 'tx_live_test',
      forwardTo: 'http://127.0.0.1:4242/webhooks/tyxter',
      signingSecret: 'whsec_test',
      listenSessionId: 'wls_123',
      fetchFn,
    });

    expect(listenUrl).toBe(
      'http://api.test/v1/webhook-events/listen?limit=20&listen_session_id=wls_123',
    );
  });

  it('backs off idle polling, uses server guidance, and resets after delivered events', async () => {
    const controller = new AbortController();
    const sleepMs: number[] = [];
    let listenCalls = 0;

    const fetchFn: FetchLike = async (input) => {
      if (!String(input).startsWith('http://api.test/')) return Response.json({ ok: true });
      listenCalls += 1;
      if (listenCalls === 3) {
        return Response.json(listenResponse([{ id: 'whev_backoff', payload: { ok: true } }], {
          cursor: 'cur_backoff',
          nextPollAfterMs: 1000,
        }));
      }
      return Response.json(
        listenResponse([], { cursor: null, nextPollAfterMs: listenCalls === 1 ? 3000 : 1000 }),
      );
    };

    const result = await runListener({
      apiUrl: 'http://api.test',
      apiKey: 'tx_sandbox_test',
      forwardTo: 'http://127.0.0.1:4242/webhooks/tyxter',
      signingSecret: 'whsec_test',
      pollIntervalMs: 1000,
      maxPollIntervalMs: 30_000,
      once: false,
      signal: controller.signal,
      jitterRatio: 0,
      fetchFn,
      sleep: async (ms) => {
        sleepMs.push(ms);
        if (sleepMs.length === 3) controller.abort();
      },
    });

    expect(result.delivered).toBe(1);
    expect(result.eventIds).toEqual(['whev_backoff']);
    expect(sleepMs).toEqual([3000, 2000, 1000]);
  });

  it.each([false, true])('preserves the server polling delay with negative jitter (delivered=%s)', async (delivered) => {
    const controller = new AbortController();
    const sleeps: number[] = [];
    await runListener({
      apiUrl: 'http://api.test', apiKey: 'tx_sandbox_test', forwardTo: 'http://local.test',
      signingSecret: 'whsec_test', pollIntervalMs: 1000, maxPollIntervalMs: 30_000,
      once: false, signal: controller.signal, random: () => 0,
      fetchFn: async (input) => String(input).startsWith('http://api.test')
        ? Response.json(listenResponse(delivered ? [{ id: 'out_test', payload: {} }] : [], {
          cursor: null, nextPollAfterMs: 10_000,
        }))
        : new Response(null, { status: 204 }),
      sleep: async (ms) => { sleeps.push(ms); controller.abort(); },
    });
    expect(sleeps).toEqual([10_000]);
  });

  it('honors Retry-After on listen rate limits and keeps listening', async () => {
    const controller = new AbortController();
    const sleepMs: number[] = [];
    let listenCalls = 0;

    const fetchFn: FetchLike = async (input) => {
      if (!String(input).startsWith('http://api.test/')) return Response.json({ ok: true });
      listenCalls += 1;
      if (listenCalls === 1) {
        return new Response(JSON.stringify({ error: { code: 'rate_limited' } }), {
          status: 429,
          headers: { 'retry-after': '2' },
        });
      }
      return Response.json(listenResponse([], { cursor: null, nextPollAfterMs: 3000 }));
    };

    await runListener({
      apiUrl: 'http://api.test',
      apiKey: 'tx_sandbox_test',
      forwardTo: 'http://127.0.0.1:4242/webhooks/tyxter',
      signingSecret: 'whsec_test',
      pollIntervalMs: 1000,
      maxPollIntervalMs: 30_000,
      once: false,
      signal: controller.signal,
      jitterRatio: 0,
      fetchFn,
      sleep: async (ms) => {
        sleepMs.push(ms);
        if (sleepMs.length === 2) controller.abort();
      },
    });

    expect(listenCalls).toBe(2);
    expect(sleepMs).toEqual([2000, 3000]);
  });

  it('honors error.retry_after_ms when Retry-After is absent', async () => {
    const controller = new AbortController();
    const sleepMs: number[] = [];
    let listenCalls = 0;

    const fetchFn: FetchLike = async (input) => {
      if (!String(input).startsWith('http://api.test/')) return Response.json({ ok: true });
      listenCalls += 1;
      if (listenCalls === 1) {
        return new Response(
          JSON.stringify({ error: { code: 'rate_limited', retry_after_ms: 1500 } }),
          { status: 429 },
        );
      }
      return Response.json(listenResponse([], { cursor: null, nextPollAfterMs: 3000 }));
    };

    await runListener({
      apiUrl: 'http://api.test',
      apiKey: 'tx_sandbox_test',
      forwardTo: 'http://127.0.0.1:4242/webhooks/tyxter',
      signingSecret: 'whsec_test',
      pollIntervalMs: 1000,
      maxPollIntervalMs: 30_000,
      once: false,
      signal: controller.signal,
      jitterRatio: 0,
      fetchFn,
      sleep: async (ms) => {
        sleepMs.push(ms);
        if (sleepMs.length === 2) controller.abort();
      },
    });

    expect(listenCalls).toBe(2);
    expect(sleepMs).toEqual([1500, 3000]);
  });

  it.each([
    ['non-2xx', async () => new Response('boom', { status: 500 }), { kind: 'http_status', statusCode: 500 }],
    ['timeout', async () => {
      throw new DOMException('local webhook forward timed out after 30000ms', 'TimeoutError');
    }, { kind: 'timeout', statusCode: null }],
    ['connection refused', async (init?: RequestInit) => fetch(await closedPortUrl(), init), {
      kind: 'connection_refused', statusCode: null,
    }],
  ])('keeps forwarding after a %s local forward failure', async (_name, failForward, expected) => {
    const controller = new AbortController();
    const attempts: string[] = [];
    const failures: unknown[] = [];
    let polls = 0;
    const result = await runListener({
      apiUrl: 'http://api.test', apiKey: 'tx_sandbox_test', forwardTo: 'http://local.test/webhook',
      signingSecret: 'whsec_test', pollIntervalMs: 1, maxPollIntervalMs: 1,
      once: false, signal: controller.signal, sleep: async () => {},
      fetchFn: async (input, init) => {
        if (String(input).startsWith('http://api.test/')) {
          polls += 1;
          return Response.json(polls === 1
            ? listenResponse([
              { id: 'whev_1', type: 'message.received', payload: {} },
              { id: 'whev_2', payload: {} },
            ], { cursor: 'cur_1' })
            : listenResponse([{ id: 'whev_3', payload: {} }], { cursor: 'cur_2' }));
        }
        const eventId = new Headers(init?.headers).get(FORWARDED_WEBHOOK_HEADERS.ID) ?? '';
        attempts.push(eventId);
        return eventId === 'whev_1' ? failForward(init) : new Response('ok');
      },
      onForwardFailure: (failure) => { failures.push(failure); },
      onBatch: ({ eventIds }) => { if (eventIds.includes('whev_3')) controller.abort(); },
    });

    expect(attempts).toEqual(['whev_1', 'whev_2', 'whev_3']);
    expect(failures).toMatchObject([{ eventId: 'whev_1', eventType: 'message.received', ...expected }]);
    expect(result).toMatchObject({
      delivered: 2, failed: 1, eventIds: ['whev_2', 'whev_3'], cursor: 'cur_2',
    });
  });

  it('stops while a local webhook forward is in flight', async () => {
    const controller = new AbortController();
    let forwardStarted!: () => void;
    const started = new Promise<void>((resolve) => { forwardStarted = resolve; });
    const fetchFn: FetchLike = async (input, init) => {
      if (String(input).startsWith('http://api.test/')) {
        return Response.json(listenResponse([{ id: 'whev_stop', payload: { ok: true } }], {
          cursor: 'cur_stop',
        }));
      }
      forwardStarted();
      if (!init?.signal) throw new Error('Forward request has no abort signal');
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    };

    const running = runListener({
      apiUrl: 'http://api.test',
      apiKey: 'tx_sandbox_test',
      forwardTo: 'http://local.test/webhook',
      signingSecret: 'whsec_test',
      pollIntervalMs: 1000,
      maxPollIntervalMs: 30_000,
      once: false,
      signal: controller.signal,
      fetchFn,
    });
    await started;
    controller.abort();

    await expect(running).resolves.toMatchObject({ delivered: 0, cursor: null });
  });

  it('times out a local webhook forward that never responds', async () => {
    const fetchFn: FetchLike = async (_input, init) => {
      if (!init?.signal) throw new Error('Forward request has no abort signal');
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    };

    await expect(forwardEvent({
      eventId: 'whev_timeout',
      payload: { ok: true },
      forwardTo: 'http://local.test/webhook',
      signingSecret: 'whsec_test',
      fetchFn,
      timeoutMs: 20,
    })).rejects.toMatchObject({
      name: 'TimeoutError',
      message: 'local webhook forward timed out after 20ms',
    });
  });

  it('does not forward when the listener signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchFn: FetchLike = async (_input, init) => {
      if (init?.signal?.aborted) throw init.signal.reason;
      return new Response('ok');
    };

    await expect(forwardEvent({
      eventId: 'whev_aborted',
      payload: { ok: true },
      forwardTo: 'http://local.test/webhook',
      signingSecret: 'whsec_test',
      fetchFn,
      signal: controller.signal,
    })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('releases the listener signal after each forward', async () => {
    const { signal } = new AbortController();
    const added = vi.spyOn(signal, 'addEventListener');
    const removed = vi.spyOn(signal, 'removeEventListener');
    let calls = 0;
    const fetchFn: FetchLike = async () => {
      calls += 1;
      return calls === 1 ? new Response('ok') : new Response('nope', { status: 500 });
    };
    const forward = () => forwardEvent({
      eventId: 'whev_release',
      payload: { ok: true },
      forwardTo: 'http://local.test/webhook',
      signingSecret: 'whsec_test',
      fetchFn,
      signal,
    });

    await forward();
    await expect(forward()).rejects.toMatchObject({ status: 500 });

    expect(added).toHaveBeenCalledTimes(2);
    expect(removed.mock.calls.map(([, listener]) => listener)).toEqual(
      added.mock.calls.map(([, listener]) => listener),
    );
  });
});

async function closedPortUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test server port.');
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${address.port}/webhook`;
}

function listenResponse(
  data: Array<{ id: string; type?: string; payload: unknown }>,
  options: { cursor: string | null; hasMore?: boolean; nextPollAfterMs?: number },
) {
  return {
    object: 'webhook_event_listen',
    data,
    has_more: options.hasMore ?? false,
    next_cursor: options.cursor,
    next_poll_after_ms: options.nextPollAfterMs,
  };
}
