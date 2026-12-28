import { writeSignIn } from 'tyxter/sign-in';

import { DEFAULT_API_URL, type SignInChoice } from './args.js';
import { printedCommand } from './command.js';
import {
  accessToken,
  type CredentialOptions,
  isForApi,
  keyEnvironment,
  readAccount,
  readProfile,
  readStoredSignIn,
  SignInEndedError,
  signInAccess,
  type SignInTarget,
  signInTarget,
  type StoredSignIn,
  tokenEnvironment,
} from './credentials.js';
import { errorMessage, HttpStatusError } from './http.js';
import { revokeToken } from './oauth.js';
import { type Account, apiErrorCode, type EnvironmentKind, type SignInOwner } from './schemas.js';

export interface AuthStatusOptions extends CredentialOptions {
  readonly keySource?: KeySource;
  readonly appUrl?: string;
}

export type KeySource = '--api-key' | 'TYXTER_API_KEY';

export interface CredentialStatus {
  readonly in_use: boolean;
  /** `active` was accepted by the API just now; `unknown` could not be asked. */
  readonly status: 'active' | 'refused' | 'ended' | 'unknown';
  readonly message?: string;
  readonly environment: EnvironmentKind;
  readonly organization: SignInOwner['organization'] | null;
  readonly project: SignInOwner['project'] | null;
  readonly name: string | null;
  readonly expires_at: string | null;
  readonly api_url: string;
}

export interface SignInStatus extends CredentialStatus {
  readonly profile: string;
}

export interface AuthStatus {
  readonly object: 'tyxter_cli_auth_status';
  readonly ok: boolean;
  readonly in_use: KeySource | 'sign_in' | null;
  readonly reason: string;
  readonly api_key: CredentialStatus | null;
  readonly sign_ins: readonly SignInStatus[];
}

export async function readAuthStatus(options: AuthStatusOptions): Promise<AuthStatus> {
  const { apiKey, apiUrl, keySource } = options;
  const [production, sandbox] = [signInTarget('production', options), signInTarget('sandbox', options)];
  const targets = production.profile === sandbox.profile ? [production] : [production, sandbox];
  const [key, ...found] = await Promise.all([
    apiKey ? keyStatus(apiKey, apiUrl ?? DEFAULT_API_URL) : null,
    ...targets.map(async (target) => {
      const stored = await readStoredSignIn(target);
      return stored ? signInStatus(stored, !apiKey && isForApi(stored.signIn, apiUrl)) : null;
    }),
  ]);
  const signIns = found.filter((status) => status !== null);
  const inUse = key && keySource ? keySource : signIns.some((one) => one.in_use) ? 'sign_in' : null;
  return {
    object: 'tyxter_cli_auth_status',
    ok: [key, ...signIns].some((one) => one?.in_use && one.status === 'active'),
    in_use: inUse,
    reason: reason(inUse, signIns.length > 0, targets),
    api_key: key ?? null,
    sign_ins: signIns,
  };
}

function reason(
  inUse: AuthStatus['in_use'],
  signedIn: boolean,
  targets: readonly SignInTarget[],
): string {
  if (inUse === '--api-key') return 'You passed --api-key. A key is used before any sign-in.';
  if (inUse === 'TYXTER_API_KEY') {
    return 'TYXTER_API_KEY is set. A key is used before any sign-in.';
  }
  if (inUse === 'sign_in') {
    return targets.length === 1
      ? `No API key is set, and profile "${targets[0]!.profile}" was chosen for every command.`
      : 'No API key is set. listen prod uses the production sign-in and the other commands the sandbox one.';
  }
  return signedIn
    ? 'No API key is set, and the sign-ins are for another API than the one named.'
    : `Not signed in and no API key is set. Run \`${printedCommand('login', targets[0]!)}\``;
}

async function keyStatus(apiKey: string, apiUrl: string): Promise<CredentialStatus> {
  const read = await ask(() => readAccount({ apiUrl, apiKey, fetchFn: fetch }));
  return describe(read, { in_use: true, environment: keyEnvironment(apiKey), api_url: apiUrl });
}

async function signInStatus(stored: StoredSignIn, inUse: boolean): Promise<SignInStatus> {
  const { target, owner } = stored;
  const { profile, environment, apiUrl } = target;
  const read = await ask(() => readAccount(signInAccess(stored)));
  const known = { in_use: inUse, environment, api_url: apiUrl };
  return { profile, ...describe(read, known, owner) };
}

type Answer = Pick<CredentialStatus, 'status' | 'message'> & { readonly account?: Account };

async function ask(read: () => Promise<Account>): Promise<Answer> {
  try {
    return { status: 'active', account: await read() };
  } catch (error) {
    if (error instanceof SignInEndedError) return { status: 'ended', message: error.message };
    if (error instanceof HttpStatusError) {
      const code = apiErrorCode(error.body);
      return {
        status: error.status === 401 || error.status === 403 ? 'refused' : 'unknown',
        message: `The API answered HTTP ${error.status}${code ? ` (${code})` : ''}.`,
      };
    }
    return { status: 'unknown', message: errorMessage(error) };
  }
}

function describe(
  { status, message, account }: Answer,
  known: Pick<CredentialStatus, 'in_use' | 'environment' | 'api_url'>,
  owner?: SignInOwner,
): CredentialStatus {
  return {
    in_use: known.in_use,
    status,
    ...(message ? { message } : {}),
    environment: account?.environment.kind ?? known.environment,
    organization: account?.organization ?? owner?.organization ?? null,
    project: account?.project ?? owner?.project ?? null,
    name: account?.api_key.name ?? null,
    expires_at: account?.api_key.expires_at ?? null,
    api_url: known.api_url,
  };
}

export function formatAuthStatus(status: AuthStatus): string {
  const source = status.in_use === 'sign_in' ? 'the stored sign-in' : status.in_use;
  const lines = [`In use: ${source ?? 'nothing'}. ${status.reason}`];
  if (status.api_key) lines.push(...formatCredential('API key', status.api_key));
  for (const signIn of status.sign_ins) {
    lines.push(...formatCredential(`Sign-in in profile ${signIn.profile}`, signIn));
  }
  return lines.join('\n');
}

function formatCredential(title: string, one: CredentialStatus): string[] {
  const state = { active: 'works', refused: 'refused', ended: 'ended', unknown: 'not checked' };
  return [
    '',
    `${title}: ${state[one.status]}, ${one.in_use ? 'in use' : 'not in use'}`,
    `  Organization: ${one.organization?.name ?? 'unknown'}`,
    `  Project: ${one.project?.name ?? 'unknown'}`,
    `  Environment: ${one.environment}`,
    ...(one.name ? [`  Name: ${one.name}`] : []),
    ...(one.expires_at ? [`  Expires: ${one.expires_at}`] : []),
    `  API: ${one.api_url}`,
    ...(one.message ? [`  ${one.message}`] : []),
  ];
}

/** The access token of the environment's sign-in, for a request made by another program. */
export async function printableToken(choice: SignInChoice): Promise<string> {
  const target = signInTarget(choice.environment, choice);
  const stored = await readStoredSignIn(target);
  if (!stored) {
    throw new Error(
      `No ${target.environment} sign-in on this computer. Run \`${printedCommand('login', target)}\``,
    );
  }
  assertEnvironment(target, stored.target.environment);
  return accessToken(stored);
}

export type LogoutResult =
  | { readonly signedIn: false }
  | { readonly signedIn: true; readonly revokeError?: string };

export async function logout(choice: SignInChoice): Promise<LogoutResult> {
  const target = signInTarget(choice.environment, choice);
  const signIn = await readProfile(target);
  if (!signIn) return { signedIn: false };
  const held = tokenEnvironment(signIn.access_token);
  if (held) assertEnvironment(target, held);
  let revokeError: string | undefined;
  try {
    await revokeToken(signIn.api_url, signIn.refresh_token);
  } catch (error) {
    revokeError = errorMessage(error);
  }
  await writeSignIn(null, target.profile);
  return { signedIn: true, revokeError };
}

/** Only a chosen profile can hold one environment's sign-in where the other is asked for. */
function assertEnvironment({ profile, environment }: SignInTarget, held: EnvironmentKind): void {
  if (held === environment) return;
  throw new Error(`Profile "${profile}" holds a ${held} sign-in, not a ${environment} one.`);
}
