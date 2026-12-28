import { createHash, randomBytes } from 'node:crypto';
import { hostname } from 'node:os';

import { SIGN_IN_CLIENT_ID } from 'tyxter/sign-in';

import { endpointUrl, errorMessage } from './http.js';
import {
  apiErrorCode,
  type EnvironmentKind,
  OAuthErrorSchema,
  type OAuthTokens,
  OAuthTokensSchema,
} from './schemas.js';

const REQUEST_TIMEOUT_MS = 15_000;

/** The API answered and refused. `code` is its OAuth error, or its `error.code`. */
export class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'OAuthError';
  }
}

export interface LoginSecrets {
  readonly verifier: string;
  readonly state: string;
}

export function createLoginSecrets(): LoginSecrets {
  return {
    verifier: randomBytes(32).toString('base64url'),
    state: randomBytes(32).toString('base64url'),
  };
}

/** Registers a sign-in request and returns the page where a person decides on it. */
export async function requestApproval(input: {
  readonly apiUrl: string;
  readonly redirectUri: string;
  readonly environment: EnvironmentKind;
  readonly secrets: LoginSecrets;
}): Promise<URL> {
  const url = endpointUrl(input.apiUrl, '/oauth/authorize');
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: SIGN_IN_CLIENT_ID,
    redirect_uri: input.redirectUri,
    code_challenge: createHash('sha256').update(input.secrets.verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state: input.secrets.state,
    resource: `${input.apiUrl}/v1`,
    environment: input.environment,
    machine_name: hostname(),
  }).toString();
  // The redirect is read here, so a refusal shows in the terminal and not in a browser.
  const response = await send(url, { redirect: 'manual' });
  const location = response.headers.get('location');
  if (response.status !== 302 || !location) return refuse(response);
  await response.body?.cancel();
  const page = URL.canParse(location) ? new URL(location) : null;
  if (page?.protocol !== 'https:' && page?.protocol !== 'http:') {
    throw new Error('The Tyxter API answered with an approval page that is not a web address.');
  }
  return page;
}

export async function exchangeCode(input: {
  readonly apiUrl: string;
  readonly redirectUri: string;
  readonly verifier: string;
  readonly code: string;
}): Promise<OAuthTokens> {
  const response = await post(input.apiUrl, '/oauth/token', {
    grant_type: 'authorization_code',
    code: input.code,
    redirect_uri: input.redirectUri,
    code_verifier: input.verifier,
  });
  if (!response.ok) return refuse(response);
  const tokens = OAuthTokensSchema.safeParse(await response.json().catch(() => null));
  // The parse error could quote the answer, which holds the tokens.
  if (!tokens.success) throw new Error('The Tyxter API answered the sign-in without valid tokens.');
  return tokens.data;
}

/** Ends a sign-in on the server. Either of its tokens names it. */
export async function revokeToken(apiUrl: string, token: string): Promise<void> {
  const response = await post(apiUrl, '/oauth/revoke', { token });
  if (!response.ok) await refuse(response);
  await response.body?.cancel();
}

function post(apiUrl: string, path: string, form: Record<string, string>): Promise<Response> {
  return send(endpointUrl(apiUrl, path), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: SIGN_IN_CLIENT_ID, ...form }).toString(),
    // Following one would hand the code or token to wherever it points.
    redirect: 'error',
  });
}

async function send(url: URL, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, {
      ...init,
      headers: { accept: 'application/json', ...init.headers },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`Could not reach the Tyxter API at ${url.origin}: ${errorMessage(error)}`);
  }
}

async function refuse(response: Response): Promise<never> {
  const text = await response.text().catch(() => '');
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  const oauth = OAuthErrorSchema.safeParse(body);
  const code = oauth.data?.error ?? apiErrorCode(text) ?? `HTTP ${response.status}`;
  const reason = oauth.data?.error_description;
  throw new OAuthError(
    code,
    `The Tyxter API refused the sign-in: ${reason ? `${reason} (${code})` : code}`,
  );
}
