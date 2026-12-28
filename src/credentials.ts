import {
  readSignIn,
  signInFilePath,
  type TyxterSignIn,
  type TyxterSignInCredential,
  TyxterSignInError,
  TyxterSignInSession,
} from 'tyxter/sign-in';

import { DEFAULT_API_URL, DEFAULT_APP_URL } from './args.js';
import { type CommandTarget, defaultProfile, printedCommand } from './command.js';
import { endpointUrl, type FetchLike, readFailure } from './http.js';
import {
  type Account,
  AccountSchema,
  apiErrorCode,
  type EnvironmentKind,
  type SignInOwner,
  SignInOwnerSchema,
  StoredAppSchema,
} from './schemas.js';

/** What a command needs to call the API, from a key or from a sign-in. */
export interface ApiAccess extends CommandTarget {
  /** With a sign-in only a marker: `fetchFn` puts in the token of the moment. */
  readonly apiKey: string;
  readonly fetchFn: FetchLike;
}

export interface CredentialOptions {
  readonly apiKey?: string;
  /** Absent when the caller named no API. */
  readonly apiUrl?: string;
  /** The `--profile` flag, which wins over TYXTER_PROFILE. */
  readonly signInProfile?: string;
}

/** A place for one sign-in, whether or not there is one yet. */
export interface SignInTarget extends CommandTarget {
  readonly profile: string;
  readonly appUrl: string;
}

export interface StoredSignIn {
  readonly target: SignInTarget;
  readonly signIn: TyxterSignIn;
  /** Absent when something other than this CLI stored the sign-in. */
  readonly owner?: SignInOwner;
}

/** The server no longer renews this sign-in, so a person has to log in again. */
export class SignInEndedError extends Error {
  constructor(target: SignInTarget) {
    super(
      `The ${target.environment} sign-in on this computer has ended. Run \`${printedCommand('login', target)}\` and try again.`,
    );
    this.name = 'SignInEndedError';
  }
}

/** What a message calls the credential in use. */
export function credentialName(access: { readonly profile?: string }): 'key' | 'sign-in' {
  return access.profile === undefined ? 'key' : 'sign-in';
}

/** Resolves flags, then variables, then defaults, once for everything that follows. */
export function signInTarget(
  environment: EnvironmentKind,
  chosen: Pick<CredentialOptions, 'apiUrl' | 'signInProfile'> & { readonly appUrl?: string } = {},
): SignInTarget {
  const { TYXTER_PROFILE, TYXTER_API_URL, TYXTER_APP_URL } = process.env;
  const origin = (address: string) =>
    URL.canParse(address) ? new URL(address).origin : address;
  return {
    environment,
    profile: chosen.signInProfile || TYXTER_PROFILE || defaultProfile(environment),
    apiUrl: origin(chosen.apiUrl || TYXTER_API_URL || DEFAULT_API_URL),
    appUrl: origin(chosen.appUrl || TYXTER_APP_URL || DEFAULT_APP_URL),
  };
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
export async function readProfile(target: SignInTarget): Promise<TyxterSignIn | null> {
  try {
    return await readSignIn(target.profile);
  } catch (error) {
    if (!isDamaged(error)) throw error;
    throw new Error(
      `The sign-ins stored in ${signInFilePath()} are damaged. Run \`${printedCommand('login', target)}\` to start over.`,
    );
  }
}

/** The sign-in that a login replaces. A damaged file holds none, and the SDK writes it anew. */
export async function readReplaced(target: SignInTarget): Promise<TyxterSignIn | null> {
  try {
    return await readSignIn(target.profile);
  } catch (error) {
    if (!isDamaged(error)) throw error;
    return null;
  }
}

/** Not a file that a newer version wrote: its sign-ins still work there, so nothing replaces it. */
function isDamaged(error: unknown): boolean {
  return error instanceof TyxterSignInError && error.code !== 'credentials_from_newer_version';
}

/** The sign-in at a target, which then names the environment and addresses it really has. */
export async function readStoredSignIn(target: SignInTarget): Promise<StoredSignIn | null> {
  const signIn = await readProfile(target);
  if (!signIn) return null;
  const environment = tokenEnvironment(signIn.access_token);
  if (!environment) {
    throw new Error(
      `This CLI cannot use the sign-in stored in profile "${target.profile}". Update the CLI, or run \`${printedCommand('login', target)}\`.`,
    );
  }
  return {
    target: {
      environment,
      profile: target.profile,
      apiUrl: signIn.api_url,
      appUrl: StoredAppSchema.safeParse(signIn).data?.app_url ?? target.appUrl,
    },
    signIn,
    owner: SignInOwnerSchema.safeParse(signIn).data,
  };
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
  const target = signInTarget(needed, options);
  const stored = await readStoredSignIn(target);
  const login = printedCommand('login', target);
  if (!stored) {
    throw new Error(
      `No ${needed} credentials. Run \`${login}\`, or pass --api-key or set TYXTER_API_KEY.`,
    );
  }
  if (!isForApi(stored.signIn, options.apiUrl)) {
    throw new Error(
      `The ${needed} sign-in on this computer is for ${stored.signIn.api_url} and is never sent to ${options.apiUrl}. Log in to that API with \`${login}\``,
    );
  }
  return signInAccess(stored);
}

export function isForApi(signIn: TyxterSignIn, apiUrl: string | undefined): boolean {
  return !apiUrl || new URL(apiUrl).origin === new URL(signIn.api_url).origin;
}

export function signInAccess(stored: StoredSignIn): ApiAccess {
  return { ...stored.target, apiKey: 'sign-in', fetchFn: signInFetch(stored) };
}

/** The valid access token of a sign-in, renewed when it is about to end. */
export async function accessToken(stored: StoredSignIn): Promise<string> {
  return (await createTokenSource(stored)()).accessToken;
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
    headers.set('authorization', `Bearer ${sent.accessToken}`);
    const response = await fetch(input, { ...init, headers });
    if (response.status !== 401) return response;
    if (apiErrorCode(await response.clone().text()) !== 'sign_in_token_invalid') return response;
    await response.body?.cancel();
    // The API refuses a token before it reads the request, so a second send
    // cannot repeat a write.
    headers.set('authorization', `Bearer ${(await token(sent)).accessToken}`);
    return fetch(input, { ...init, headers });
  };
}

function createTokenSource(
  stored: StoredSignIn,
): (refused?: TyxterSignInCredential) => Promise<TyxterSignInCredential> {
  const { target, owner } = stored;
  const session = new TyxterSignInSession({ profile: target.profile });
  return async (refused) => {
    let credential: TyxterSignInCredential;
    try {
      credential = await session.credential(refused);
    } catch (error) {
      if (!(error instanceof TyxterSignInError)) throw error;
      if (error.code !== 'sign_in_ended' && error.code !== 'credentials_missing') throw error;
      throw new SignInEndedError(target);
    }
    // Another login can replace the sign-in while a command runs. Going on
    // would mix two projects, or hand production events to a sandbox command.
    const now = await readStoredSignIn(target);
    if (
      now &&
      (now.target.environment !== target.environment ||
        now.target.apiUrl !== target.apiUrl ||
        now.owner?.environment.id !== owner?.environment.id)
    ) {
      throw new Error(
        'The sign-in on this computer was replaced by one for another project. Run the command again.',
      );
    }
    return credential;
  };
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
