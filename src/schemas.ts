import { z } from 'zod';

import { printable } from './http.js';

export const ListenWebhookEventSchema = z
  .object({
    id: z.string(),
    type: z.string().optional(),
    source_id: z.string().optional(),
    trace_id: z.string().optional(),
    created_at: z.string().optional(),
    payload: z.unknown(),
  })
  .passthrough();

/** The environment an event payload names, which is the environment it came from. */
const EventEnvironmentSchema = z.object({ environment: z.string() });

export function eventEnvironment(event: { readonly payload?: unknown }): string | null {
  const envelope = EventEnvironmentSchema.safeParse(event.payload);
  return envelope.success ? envelope.data.environment : null;
}

const ApiErrorBodySchema = z.object({ error: z.object({ code: z.string() }) });

/** The `error.code` of an API error body, when it has one. */
export function apiErrorCode(body: string): string | undefined {
  try {
    return ApiErrorBodySchema.parse(JSON.parse(body)).error.code;
  } catch {
    return undefined;
  }
}

export const WebhookDeliveryAttemptSchema = z
  .object({
    id: z.string(),
    status: z.string(),
    attempt: z.number().int(),
    status_code: z.number().int().nullable().optional(),
    response_body_redacted: z.string().nullable().optional(),
    error_message: z.string().nullable().optional(),
    next_retry_at: z.string().nullable().optional(),
    created_at: z.string(),
  })
  .passthrough();

export const WebhookEventLogSchema = z
  .object({
    id: z.string(),
    object: z.literal('webhook_event'),
    endpoint_id: z.string().nullable(),
    type: z.string(),
    source_type: z.string(),
    source_id: z.string(),
    payload: z.unknown(),
    status: z.string(),
    trace_id: z.string(),
    created_at: z.string(),
    attempts: z.array(WebhookDeliveryAttemptSchema),
  })
  .passthrough();

export type WebhookEventLog = z.infer<typeof WebhookEventLogSchema>;

export const ListenWebhookEventEnvelopeSchema = z.union([
  WebhookEventLogSchema,
  ListenWebhookEventSchema,
]);

export const ListenWebhookEventsResponseSchema = z.object({
  object: z.literal('webhook_event_listen'),
  data: z.array(ListenWebhookEventEnvelopeSchema),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
  next_poll_after_ms: z.number().int().min(0).optional(),
});

export type ListenWebhookEventsResponse = z.infer<typeof ListenWebhookEventsResponseSchema>;

export const ListWebhookEventsResponseSchema = z.object({
  object: z.literal('list'),
  data: z.array(WebhookEventLogSchema),
  has_more: z.boolean(),
  next_cursor: z.string().nullable(),
});

export type ListWebhookEventsResponse = z.infer<typeof ListWebhookEventsResponseSchema>;

export const WebhookListenSessionResponseSchema = z.object({
  id: z.string(),
  object: z.literal('webhook_listen_session'),
  environment: z.literal('production'),
  status: z.enum(['active', 'disabled', 'expired']),
  expires_at: z.iso.datetime({ offset: true }),
  disabled_at: z.string().nullable(),
  created_at: z.string(),
  trace_id: z.string(),
  poll_endpoint: z.literal('/v1/webhook-events/listen'),
  retrieve_endpoint: z.literal('/v1/webhook-events/listen/:outbox_event_id'),
});

export type WebhookListenSessionResponse = z.infer<
  typeof WebhookListenSessionResponseSchema
>;

export const InboundSandboxMessageRequestSchema = z.object({
  channel: z.enum(['whatsapp', 'instagram']).optional(),
  from: z.string().min(1),
  to: z.string().min(1),
  type: z.literal('text'),
  text: z.object({
    body: z.string().min(1),
  }),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type InboundSandboxMessageRequest = z.infer<typeof InboundSandboxMessageRequestSchema>;

export const MessageResponseSchema = z
  .object({
    id: z.string(),
    object: z.literal('message'),
    status: z.string(),
    environment: z.string(),
    created_at: z.string(),
    trace_id: z.string(),
  })
  .passthrough();

export type MessageResponse = z.infer<typeof MessageResponseSchema>;

const EnvironmentKindSchema = z.enum(['production', 'sandbox']);

export type EnvironmentKind = z.infer<typeof EnvironmentKindSchema>;

const PrintableSchema = z.string().transform(printable);
const NamedSchema = z.object({ id: PrintableSchema, name: PrintableSchema });

/** What `GET /v1/account` says about the credential that asked. */
export const AccountSchema = z.object({
  organization: NamedSchema,
  project: NamedSchema,
  environment: z.object({ id: z.string(), kind: EnvironmentKindSchema }),
  api_key: z.object({ name: PrintableSchema, expires_at: PrintableSchema.nullable() }),
});

export type Account = z.infer<typeof AccountSchema>;

/** The fields of a stored sign-in that this CLI writes beside the SDK's own. */
export const SignInOwnerSchema = AccountSchema.omit({ api_key: true });

export type SignInOwner = z.infer<typeof SignInOwnerSchema>;

/** The dashboard a stored sign-in was approved on, to name it when a new login is needed. */
export const StoredAppSchema = z.object({ app_url: z.url() });

export const OAuthTokensSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().positive(),
});

export type OAuthTokens = z.infer<typeof OAuthTokensSchema>;

export const OAuthErrorSchema = z.object({
  error: PrintableSchema,
  error_description: PrintableSchema.optional(),
});

const LoginFileBaseSchema = z.object({
  environment: EnvironmentKindSchema,
  /** Fixed when the login starts: the shell that finishes it can have other variables. */
  profile: z.string(),
  api_url: z.url(),
  app_url: z.url(),
  expires_at: z.iso.datetime(),
});

/** What the commands of one login that prints JSON share. */
export const LoginFileSchema = z.discriminatedUnion('status', [
  /** A background process waits for the browser. It keeps the verifier to itself. */
  LoginFileBaseSchema.extend({
    status: z.literal('waiting_for_approval'),
    approval_url: z.url(),
    pid: z.number().int().positive(),
  }),
  /** Nothing waits: `--code` brings the answer. */
  LoginFileBaseSchema.extend({
    status: z.literal('waiting_for_code'),
    verifier: z.string(),
  }),
  LoginFileBaseSchema.extend({
    status: z.literal('signed_in'),
    owner: SignInOwnerSchema,
    warning: z.string().optional(),
  }),
  LoginFileBaseSchema.extend({ status: z.literal('failed'), message: z.string() }),
]);

export type LoginFile = z.infer<typeof LoginFileSchema>;
