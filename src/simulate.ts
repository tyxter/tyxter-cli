import { credentialName } from './credentials.js';
import { endpointUrl, type FetchLike, HttpStatusError, readFailure } from './http.js';
import {
  apiErrorCode,
  InboundSandboxMessageRequestSchema,
  MessageResponseSchema,
  type InboundSandboxMessageRequest,
  type MessageResponse,
} from './schemas.js';

const simulationEndedMessage = (credential: string) =>
  `This sandbox ${credential} no longer simulates messages: it reads your production environment and only checks writes. ` +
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
  /** The stored sign-in in use; absent with a key. */
  readonly profile?: string;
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
  if (!response.ok) await readSimulationFailure(response, credentialName(options));

  return MessageResponseSchema.parse(await response.json());
}

/** A sandbox key that reads production is refused here with `dry_run_unsupported`. */
async function readSimulationFailure(response: Response, credential: string): Promise<never> {
  try {
    return await readFailure(response, 'sandbox inbound simulation');
  } catch (error) {
    if (!(error instanceof HttpStatusError) || apiErrorCode(error.body) !== 'dry_run_unsupported') {
      throw error;
    }
    throw new HttpStatusError(
      simulationEndedMessage(credential), error.status, error.body, error.action,
    );
  }
}
