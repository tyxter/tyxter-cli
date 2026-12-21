import { endpointUrl, type FetchLike, HttpStatusError, readFailure } from './http.js';
import {
  ApiErrorBodySchema,
  InboundSandboxMessageRequestSchema,
  MessageResponseSchema,
  type InboundSandboxMessageRequest,
  type MessageResponse,
} from './schemas.js';

const SIMULATION_ENDED_MESSAGE =
  'This sandbox key no longer simulates messages: it reads your production environment and only checks writes. ' +
  'To test with a real event, run tyxter listen --from-now --events message.received --forward-to <url> and send a WhatsApp message from your phone to your connected number. ' +
  'To connect a number, open https://tyxter.com/connect-whatsapp';

export interface SimulateInboundOptions {
  readonly apiUrl: string;
  readonly apiKey: string;
  readonly channel?: 'whatsapp' | 'instagram';
  readonly from: string;
  readonly to: string;
  readonly body: string;
  readonly traceId?: string;
  readonly idempotencyKey?: string;
  readonly metadata?: Record<string, unknown>;
  readonly fetchFn?: FetchLike;
}

export async function simulateInboundMessage(
  options: SimulateInboundOptions,
): Promise<MessageResponse> {
  const fetchFn = options.fetchFn ?? fetch;
  const request: InboundSandboxMessageRequest = {
    ...(options.channel ? { channel: options.channel } : {}),
    from: options.from,
    to: options.to,
    type: 'text',
    text: { body: options.body },
    ...(options.metadata ? { metadata: options.metadata } : {}),
  };
  const payload = InboundSandboxMessageRequestSchema.parse(request);
  const headers: Record<string, string> = {
    authorization: `Bearer ${options.apiKey}`,
    accept: 'application/json',
    'content-type': 'application/json',
  };
  if (options.traceId) headers['tyxter-trace-id'] = options.traceId;
  if (options.idempotencyKey) headers['idempotency-key'] = options.idempotencyKey;

  const response = await fetchFn(endpointUrl(options.apiUrl, '/v1/sandbox/inbound-messages'), {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  if (!response.ok) await readSimulationFailure(response);

  return MessageResponseSchema.parse(await response.json());
}

/** A sandbox key that reads production is refused here with `dry_run_unsupported`. */
async function readSimulationFailure(response: Response): Promise<never> {
  try {
    return await readFailure(response, 'sandbox inbound simulation');
  } catch (error) {
    if (!(error instanceof HttpStatusError) || errorCode(error.body) !== 'dry_run_unsupported') {
      throw error;
    }
    throw new HttpStatusError(SIMULATION_ENDED_MESSAGE, error.status, error.body, error.action);
  }
}

function errorCode(body: string): string | undefined {
  try {
    return ApiErrorBodySchema.parse(JSON.parse(body)).error.code;
  } catch {
    return undefined;
  }
}
