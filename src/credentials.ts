import {
  readSignIn,
  signInFilePath,
  type TyxterSignIn,
  TyxterSignInError,
  TyxterSignInSession,
} from 'tyxter/sign-in';

import { DEFAULT_API_URL } from './args.js';
import { cliCommand } from './command.js';
import { endpointUrl, type FetchLike, readFailure } from './http.js';
import {
  type Account,
  AccountSchema,
  apiErrorCode,
  type EnvironmentKind,
  type SignInOwner,
  SignInOwnerSchema,
} from './schemas.js';

/** What a command needs to call the API, from a key or from a sign-in. */
export interface ApiAccess {
  readonly apiUrl: string;
  /** With a sign-in only a marker: `fetchFn` puts in the token of the moment. */
  readonly apiKey: string;
  readonly environment: EnvironmentKind;
  readonly fetchFn: FetchLike;
  /** The stored sign-in in use; absent with a key. */
  readonly profile?: string;
}

export interface CredentialOptions {
  readonly apiKey?: string;
  /** Absent when the caller named no API. */
  readonly apiUrl?: string;
}

export interface StoredSignIn {
  readonly profile: string;
  readonly environment: EnvironmentKind;
  readonly signIn: TyxterSignIn;
  /** Absent when something other than this CLI stored the sign-in. */
  readonly owner?: SignInOwner;
}

/** The server no longer renews this sign-in, so a person has to log in again. */
export class SignInEndedError extends Error {
  constructor(environment: EnvironmentKind) {
    super(
      `The ${environment} sign-in on this computer has ended. Run \`${loginCommand(environment)}\` and try again.`,
    );
    this.name = 'SignInEndedError';
  }
}

/** What a message calls the credential in use. */
export function credentialName(access: { readonly profile?: string }): 'key' | 'sign-in' {
  return access.profile === undefined ? 'key' : 'sign-in';
}

export function profileFor(environment: EnvironmentKind): string {
  return process.env.TYXTER_PROFILE || (environment === 'sandbox' ? 'sandbox' : 'default');
}

export function loginCommand(environment: EnvironmentKind): string {
  return cliCommand(['login', ...(environment === 'sandbox' ? ['--sandbox'] : [])]);
}

/** Of a key, or of an access token that `auth token` printed and was passed as one. */
export function keyEnvironment(apiKey: string): EnvironmentKind {
  const signedIn = tokenEnvironment(apiKey);
  if (signedIn) return signedIn;
  return apiKey.startsWith('tx_live_') ? 'production' : 'sandbox';
}

/** Null for a token the server would not issue. */
export function tokenEnvironment(accessToken: string): EnvironmentKind | null {
  if (accessToken.startsWith('tyxter_at_live_')) return 'production';
  return accessToken.startsWith('tyxter_at_sandbox_') ? 'sandbox' : null;
}

/** Any sign-in the SDK can read, also one this CLI cannot use. */
export async function readProfile(profile: string): Promise<TyxterSignIn | null> {
  try {
    return await readSignIn(profile);
  } catch (error) {
    if (!isDamaged(error)) throw error;
    throw new Error(
      `The sign-ins stored in ${signInFilePath()} are damaged. Log in again with \`${loginCommand('production')}\`, or with --sandbox for sandbox.`,
    );
  }
}

/** The sign-in that a login replaces. A damaged file holds none, and the SDK writes it anew. */
export async function readReplaced(profile: string): Promise<TyxterSignIn | null> {
  try {
    return await readSignIn(profile);
  } catch (error) {
    if (!isDamaged(error)) throw error;
    return null;
  }
}

/** Not a file that a newer version wrote: its sign-ins still work there, so nothing replaces it. */
function isDamaged(error: unknown): boolean {
  return error instanceof TyxterSignInError && error.code !== 'credentials_from_newer_version';
}

export async function readStoredSignIn(profile: string): Promise<StoredSignIn | null> {
  const signIn = await readProfile(profile);
  if (!signIn) return null;
  const environment = tokenEnvironment(signIn.access_token);
  if (!environment) {
    throw new Error(
      `This CLI cannot use the sign-in stored in profile "${profile}". Update the CLI, or log in again.`,
    );
  }
  return { profile, environment, signIn, owner: SignInOwnerSchema.safeParse(signIn).data };
}

/** A key wins over a sign-in. Commands that need a production key name `production`. */
export async function resolveAccess(
  options: CredentialOptions,
  needed: EnvironmentKind,
): Promise<ApiAccess> {
  if (options.apiKey) {
    return {
      apiUrl: options.apiUrl ?? DEFAULT_API_URL,
      apiKey: options.apiKey,
      environment: keyEnvironment(options.apiKey),
      fetchFn: fetch,
    };
  }
  const stored = await readStoredSignIn(profileFor(needed));
  if (!stored) throw new Error(missingMessage(needed));
  if (!isForApi(stored.signIn, options.apiUrl)) {
    throw new Error(
      `The ${needed} sign-in on this computer is for ${stored.signIn.api_url} and is never sent to ${options.apiUrl}. Log in to that API with \`${loginCommand(needed)} --api-url ${options.apiUrl}\``,
    );
  }
  return signInAccess(stored);
}

export function isForApi(signIn: TyxterSignIn, apiUrl: string | undefined): boolean {
  return !apiUrl || new URL(apiUrl).origin === new URL(signIn.api_url).origin;
}

export function signInAccess(stored: StoredSignIn): ApiAccess {
  return {
    apiUrl: stored.signIn.api_url,
    apiKey: 'sign-in',
    environment: stored.environment,
    fetchFn: signInFetch(stored),
    profile: stored.profile,
  };
}

/** The valid access token of a sign-in, renewed when it is about to end. */
export async function accessToken(stored: StoredSignIn): Promise<string> {
  return createTokenSource(stored)();
}

/**
 * Sends each request with the token of the moment, so a command can outlive one.
 * A request without an authorization header is for the local app: it gets none.
 */
function signInFetch(stored: StoredSignIn): FetchLike {
  const token = createTokenSource(stored);
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    if (!headers.has('authorization')) return fetch(input, init);
    const sent = await token();
    headers.set('authorization', `Bearer ${sent}`);
    const response = await fetch(input, { ...init, headers });
    if (response.status !== 401) return response;
    if (apiErrorCode(await response.clone().text()) !== 'sign_in_token_invalid') return response;
    await response.body?.cancel();
    // The API refuses a token before it reads the request, so a second send
    // cannot repeat a write.
    headers.set('authorization', `Bearer ${await token(sent)}`);
    return fetch(input, { ...init, headers });
  };
}

function createTokenSource(stored: StoredSignIn): (refused?: string) => Promise<string> {
  const { profile, environment, owner } = stored;
  const session = new TyxterSignInSession({ profile });
  return async (refused) => {
    let token: string;
    try {
      token = (await session.credential(refused)).accessToken;
    } catch (error) {
      if (!(error instanceof TyxterSignInError)) throw error;
      if (error.code !== 'sign_in_ended' && error.code !== 'credentials_missing') throw error;
      throw new SignInEndedError(environment);
    }
    // Another login can replace the sign-in while a command runs. Going on
    // would mix two projects, or hand production events to a sandbox command.
    const current = await readStoredSignIn(profile);
    if (
      current &&
      (current.environment !== environment ||
        current.signIn.api_url !== stored.signIn.api_url ||
        current.owner?.environment.id !== owner?.environment.id)
    ) {
      throw new Error(
        'The sign-in on this computer was replaced by one for another project. Run the command again.',
      );
    }
    return token;
  };
}

function missingMessage(needed: EnvironmentKind): string {
  return `No ${needed} credentials. Run \`${loginCommand(needed)}\`, or pass --api-key or set TYXTER_API_KEY.`;
}

export async function readAccount(
  access: Pick<ApiAccess, 'apiUrl' | 'apiKey' | 'fetchFn'>,
): Promise<Account> {
  const response = await access.fetchFn(endpointUrl(access.apiUrl, '/v1/account'), {
    headers: { authorization: `Bearer ${access.apiKey}`, accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) await readFailure(response, 'account read');
  return AccountSchema.parse(await response.json());
}
