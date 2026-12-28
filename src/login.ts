import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';

import { signInFilePath, type TyxterSignIn, writeSignIn } from 'tyxter/sign-in';

import { DEFAULT_API_URL, DEFAULT_APP_URL } from './args.js';
import { hasLocalBrowser, openBrowser } from './browser.js';
import { cliArgv, cliCommand } from './command.js';
import {
  keyEnvironment,
  loginCommand,
  profileFor,
  readAccount,
  readReplaced,
  tokenEnvironment,
} from './credentials.js';
import { errorMessage } from './http.js';
import { openLoginCallback } from './login-callback.js';
import {
  createLoginId,
  LOGIN_TTL_MS,
  prepareLoginDirectory,
  readLoginFile,
  removeLoginFile,
  writeLoginFile,
} from './login-file.js';
import {
  createLoginSecrets,
  exchangeCode,
  OAuthError,
  requestApproval,
  revokeToken,
} from './oauth.js';
import type { EnvironmentKind, LoginFile, OAuthTokens, SignInOwner } from './schemas.js';

export interface LoginOptions {
  readonly environment: EnvironmentKind;
  /** The API's origin. */
  readonly apiUrl: string;
  /** The dashboard's origin, for the page that shows a code. */
  readonly appUrl: string;
  readonly noBrowser: boolean;
  readonly json: boolean;
}

export interface CompleteLoginOptions {
  readonly id: string;
  readonly code?: string;
  /** Where the login's file is, when the shell that started it had chosen a directory. */
  readonly configDir?: string;
  readonly json: boolean;
}

/** Fixed when a login starts: whoever finishes it can have another TYXTER_PROFILE. */
interface LoginTarget extends Pick<LoginOptions, 'apiUrl' | 'environment'> {
  readonly profile: string;
}

interface LoginResult {
  readonly owner: SignInOwner;
  /** Something the person should know that did not stop the login. */
  readonly warning?: string;
}

const START_TIMEOUT_MS = 30_000;
const CODE_ATTEMPTS = 3;

export async function runLogin(options: LoginOptions): Promise<void> {
  await prepareLoginDirectory();
  // Fails now, not after the approval, when this version may not write the sign-ins.
  await readReplaced(profileFor(options.environment));
  const codePage = options.noBrowser || !hasLocalBrowser();
  if (options.json || !hasTerminal()) {
    await (codePage ? printCodeLogin(options) : printBrowserLogin(options));
    return;
  }
  printResult(await (codePage ? codeLogin(options) : browserLogin(options)), false);
}

function hasTerminal(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

async function browserLogin(options: LoginOptions): Promise<LoginResult> {
  const login = await startBrowserLogin(options);
  const opened = await openBrowser(login.approvalUrl);
  console.log(
    opened
      ? 'Approve the sign-in in your browser. If it did not open, use this link:'
      : 'Open this link on this computer to approve the sign-in:',
  );
  console.log(login.approvalUrl.href);
  console.log('For a browser on another computer, stop this and add --no-browser.');
  return login.finish();
}

/** Asks for approval with the answer coming back to a port of this computer. */
async function startBrowserLogin(options: LoginOptions) {
  const { apiUrl, environment } = options;
  const target: LoginTarget = { apiUrl, environment, profile: profileFor(environment) };
  const secrets = createLoginSecrets();
  const callback = await openLoginCallback({ state: secrets.state, issuer: apiUrl });
  const { redirectUri } = callback;
  const expiresAt = new Date(Date.now() + LOGIN_TTL_MS);
  let approvalUrl: URL;
  try {
    approvalUrl = await requestApproval({ apiUrl, redirectUri, environment, secrets });
  } catch (error) {
    await callback.close();
    throw error;
  }
  const finish = async (): Promise<LoginResult> => {
    try {
      const answer = await before(expiresAt, callback.answer);
      if (!answer) throw expired(environment);
      if ('error' in answer.result) {
        if (answer.result.error !== 'access_denied') {
          await answer.fail();
          throw new Error(`The sign-in failed. Run \`${loginCommand(environment)}\` to try again.`);
        }
        await answer.redirect(`${approvalUrl.origin}/oauth/cli/code?error=access_denied`);
        throw new Error('The sign-in was denied. Nothing changed on this computer.');
      }
      let stored: StoredLogin;
      try {
        const { code } = answer.result;
        const { verifier } = secrets;
        stored = await store(target, await exchangeCode({ apiUrl, redirectUri, verifier, code }));
      } catch (error) {
        await answer.fail();
        throw error;
      }
      await answer.redirect(`${approvalUrl.origin}/oauth/cli/done`);
      return await endReplaced(stored);
    } finally {
      await callback.close();
    }
  };
  return { target, approvalUrl, expiresAt, finish };
}

async function codeLogin(options: LoginOptions): Promise<LoginResult> {
  const login = await startCodeLogin(options);
  console.log('Open this link in any browser and approve the sign-in:');
  console.log(login.approvalUrl.href);
  for (let attempt = 1; ; attempt += 1) {
    const code = await askForCode(login.expiresAt, options.environment);
    let tokens: OAuthTokens;
    try {
      tokens = await exchangePastedCode(login, code);
    } catch (error) {
      if (!(error instanceof RefusedCodeError) || attempt === CODE_ATTEMPTS) throw error;
      console.error(error.message);
      continue;
    }
    return endReplaced(await store(login.target, tokens));
  }
}

async function startCodeLogin(options: LoginOptions) {
  const { apiUrl, appUrl, environment } = options;
  const target: LoginTarget = { apiUrl, environment, profile: profileFor(environment) };
  const secrets = createLoginSecrets();
  const redirectUri = `${appUrl}/oauth/cli/code`;
  const expiresAt = new Date(Date.now() + LOGIN_TTL_MS);
  let approvalUrl: URL;
  try {
    approvalUrl = await requestApproval({ apiUrl, redirectUri, environment, secrets });
  } catch (error) {
    const guessed = apiUrl !== DEFAULT_API_URL && appUrl === DEFAULT_APP_URL;
    if (!guessed || !(error instanceof OAuthError) || error.code !== 'invalid_request') throw error;
    throw new Error(
      `${error.message}\n--no-browser used the dashboard ${appUrl}. Name the one of ${apiUrl} with --app-url or TYXTER_APP_URL.`,
    );
  }
  return { target, redirectUri, verifier: secrets.verifier, approvalUrl, expiresAt };
}

/** The API gives one answer for a wrong and an expired code, which lives five minutes. */
class RefusedCodeError extends Error {
  constructor(environment: EnvironmentKind) {
    super(
      `That code is wrong or expired. Copy it from the page again, or start over with \`${loginCommand(environment)} --no-browser\`.`,
    );
  }
}

async function exchangePastedCode(
  login: { target: LoginTarget; redirectUri: string; verifier: string },
  code: string,
): Promise<OAuthTokens> {
  const { target, redirectUri, verifier } = login;
  try {
    return await exchangeCode({ apiUrl: target.apiUrl, redirectUri, verifier, code });
  } catch (error) {
    if (!(error instanceof OAuthError) || error.code !== 'invalid_grant') throw error;
    throw new RefusedCodeError(target.environment);
  }
}

async function askForCode(expiresAt: Date, environment: EnvironmentKind): Promise<string> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const closed = new Promise<null>((resolve) => terminal.once('close', () => resolve(null)));
  try {
    for (;;) {
      const question = terminal.question('Paste the code the page shows: ');
      // Closing the terminal also rejects the question that is still open.
      question.catch(() => {});
      const line = await before(expiresAt, Promise.race([question.catch(() => null), closed]));
      // Leaves the prompt's line before the reason is printed.
      if (!line && line !== '') process.stdout.write('\n');
      if (line === undefined) throw expired(environment);
      if (line === null) throw new Error('Login canceled. Nothing changed on this computer.');
      if (line.trim()) return line.trim();
    }
  } finally {
    terminal.close();
  }
}

/** Leaves a process behind that waits for the browser, and prints how to follow it. */
async function printBrowserLogin(options: LoginOptions): Promise<void> {
  const id = createLoginId();
  const [node, ...cli] = cliArgv();
  const child = spawn(
    node!,
    [
      ...cli,
      'login',
      '--background',
      id,
      '--api-url',
      options.apiUrl,
      ...(options.environment === 'sandbox' ? ['--sandbox'] : []),
    ],
    { detached: true, stdio: 'ignore', windowsHide: true },
  );
  let gone = false;
  child.once('error', () => (gone = true));
  child.once('exit', () => (gone = true));
  const deadline = Date.now() + START_TIMEOUT_MS;
  let file = await readLoginFile(id);
  while (!file) {
    // It can write its file and exit between the two reads.
    const last = gone || Date.now() > deadline;
    if (!last) await delay(50);
    file = await readLoginFile(id);
    if (!file && last) {
      child.kill();
      throw new Error('Could not start the process that waits for the sign-in. Try --no-browser.');
    }
  }
  child.unref();
  if (file.status !== 'waiting_for_approval') {
    await removeLoginFile(id);
    throw new Error(file.status === 'failed' ? file.message : 'The login ended early. Try again.');
  }
  const approvalUrl = new URL(file.approval_url);
  const opened = await openBrowser(approvalUrl);
  const elsewhere = startCommand({ ...options, appUrl: approvalUrl.origin }, '--no-browser');
  printJson({
    object: 'tyxter_cli_login',
    status: file.status,
    environment: file.environment,
    approval_url: file.approval_url,
    browser_opened: opened,
    expires_at: file.expires_at,
    complete_command: completeCommand(id),
    next_step: `Give the person approval_url and ask them to approve it on this computer. Then run complete_command: it waits for their decision and exits 0 when this computer is signed in, or 1 with the reason on stderr. If it is interrupted, run it again. If their browser is on another device, its answer cannot reach this computer: run \`${elsewhere}\` instead.`,
  });
}

/** The command that starts this login again, in a shell without its environment. */
function startCommand(options: LoginOptions, ...extra: string[]): string {
  const { environment, apiUrl, appUrl } = options;
  return cliCommand([
    'login',
    ...(environment === 'sandbox' ? ['--sandbox'] : []),
    ...(apiUrl === DEFAULT_API_URL ? [] : ['--api-url', apiUrl]),
    ...(appUrl === DEFAULT_APP_URL ? [] : ['--app-url', appUrl]),
    ...extra,
  ]);
}

function completeCommand(id: string, ...extra: string[]): string {
  const { TYXTER_CONFIG_DIR, XDG_CONFIG_HOME } = process.env;
  const directory = TYXTER_CONFIG_DIR || XDG_CONFIG_HOME ? dirname(signInFilePath()) : undefined;
  return cliCommand([
    'login', '--complete', id,
    ...(directory ? ['--config-dir', resolve(directory)] : []),
    ...extra,
  ]);
}

/** The process that `printBrowserLogin` leaves behind. Its only output is the file. */
export async function runBackgroundLogin(options: LoginOptions, id: string): Promise<void> {
  const { environment } = options;
  const profile = profileFor(environment);
  let expiresAt = new Date(Date.now() + LOGIN_TTL_MS);
  try {
    const login = await startBrowserLogin(options);
    ({ expiresAt } = login);
    const base = { environment, profile, expires_at: expiresAt.toISOString() };
    await writeLoginFile(id, {
      ...base,
      status: 'waiting_for_approval',
      approval_url: login.approvalUrl.href,
      pid: process.pid,
    });
    await writeLoginFile(id, { ...base, status: 'signed_in', ...(await login.finish()) });
  } catch (error) {
    await writeLoginFile(id, {
      environment,
      profile,
      expires_at: expiresAt.toISOString(),
      status: 'failed',
      message: errorMessage(error),
    });
  }
}

async function printCodeLogin(options: LoginOptions): Promise<void> {
  const login = await startCodeLogin(options);
  const id = createLoginId();
  await writeLoginFile(id, {
    status: 'waiting_for_code',
    environment: login.target.environment,
    profile: login.target.profile,
    expires_at: login.expiresAt.toISOString(),
    api_url: login.target.apiUrl,
    redirect_uri: login.redirectUri,
    verifier: login.verifier,
  });
  printJson({
    object: 'tyxter_cli_login',
    status: 'waiting_for_code',
    environment: options.environment,
    approval_url: login.approvalUrl.href,
    browser_opened: false,
    expires_at: login.expiresAt.toISOString(),
    complete_command: completeCommand(id, '--code', 'CODE'),
    next_step:
      'Give the person approval_url and ask them to approve it in any browser and send you the code the page shows. Then run complete_command with that code in place of CODE: it exits 0 when this computer is signed in, or 1 with the reason on stderr.',
  });
}

/** Finishes a login that printed JSON. */
export async function completeLogin(options: CompleteLoginOptions): Promise<void> {
  const { id, code, configDir } = options;
  const usual = signInFilePath();
  // The SDK finds its file through this variable.
  if (configDir) process.env.TYXTER_CONFIG_DIR = configDir;
  const elsewhere = signInFilePath() !== usual;
  let file = await readLogin(id);
  const { environment, profile } = file;
  let result: LoginResult;
  if (file.status === 'waiting_for_code') {
    if (!code) {
      throw new Error('This login needs the code the approval page shows. Pass it with --code.');
    }
    if (Date.now() > Date.parse(file.expires_at)) {
      await removeLoginFile(id);
      throw expired(environment);
    }
    const target: LoginTarget = { apiUrl: file.api_url, environment, profile };
    const login = { target, redirectUri: file.redirect_uri, verifier: file.verifier };
    // The file stays after a refusal, so a code that was copied badly can be sent again.
    const tokens = await exchangePastedCode(login, code);
    await removeLoginFile(id);
    result = await endReplaced(await store(target, tokens));
  } else {
    if (code) throw new Error('This login finishes in the browser. Run it again without --code.');
    // The background process ends the wait at that date; the margin is for one that hangs.
    const deadline = Date.parse(file.expires_at) + START_TIMEOUT_MS;
    while (file.status === 'waiting_for_approval') {
      const waiting: boolean = isRunning(file.pid) && Date.now() < deadline;
      if (waiting) await delay(250);
      file = await readLogin(id);
      if (!waiting && file.status === 'waiting_for_approval') {
        await removeLoginFile(id);
        throw new Error(
          `The process that waited for the approval was stopped. Run \`${loginCommand(environment)} --no-browser\` instead: it leaves nothing running.`,
        );
      }
    }
    await removeLoginFile(id);
    if (file.status === 'failed') throw new Error(file.message);
    if (file.status !== 'signed_in') throw new Error('The login ended early. Try again.');
    result = file;
  }
  printResult(result, options.json || !hasTerminal(), [
    ...(profile === profileFor(environment) ? [] : [`TYXTER_PROFILE=${profile}`]),
    ...(elsewhere ? [`TYXTER_CONFIG_DIR=${configDir}`] : []),
  ]);
}

async function readLogin(id: string): Promise<LoginFile> {
  const file = await readLoginFile(id);
  if (file) return file;
  throw new Error(
    `No login with id ${id} waits here. \`${cliCommand(['auth', 'status'])}\` shows whether this computer is signed in.`,
  );
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

interface StoredLogin {
  readonly owner: SignInOwner;
  readonly replaced: TyxterSignIn | null;
}

/** Checks and saves the new sign-in. One that cannot be used here is ended, not left behind. */
async function store(target: LoginTarget, tokens: OAuthTokens): Promise<StoredLogin> {
  const { apiUrl, environment, profile } = target;
  const receivedAt = Date.now();
  try {
    if (tokenEnvironment(tokens.access_token) !== environment) {
      throw new Error(`The Tyxter API answered with a sign-in that is not for ${environment}.`);
    }
    const { api_key: _key, ...owner } = await readAccount({
      apiUrl,
      apiKey: tokens.access_token,
      fetchFn: fetch,
    });
    const replaced = await readReplaced(profile);
    await writeSignIn(
      {
        api_url: apiUrl,
        access_token: tokens.access_token,
        access_token_expires_at: new Date(receivedAt + tokens.expires_in * 1000).toISOString(),
        refresh_token: tokens.refresh_token,
        ...owner,
      },
      profile,
    );
    return { owner, replaced };
  } catch (error) {
    await revokeToken(apiUrl, tokens.refresh_token).catch(() => {});
    throw new Error(`The sign-in was approved but not saved: ${errorMessage(error)}`);
  }
}

/** The person no longer has a use for the sign-in this one replaced. */
async function endReplaced({ owner, replaced }: StoredLogin): Promise<LoginResult> {
  if (!replaced) return { owner };
  try {
    await revokeToken(replaced.api_url, replaced.refresh_token);
    return { owner };
  } catch (error) {
    return {
      owner,
      warning: `The sign-in this one replaced is still valid on the server (${errorMessage(error)}). Revoke it on the API keys page of the dashboard.`,
    };
  }
}

/** `settings` are what this shell lacks to use the sign-in it finished. */
function printResult(
  { owner, warning }: LoginResult,
  json: boolean,
  settings: readonly string[] = [],
): void {
  const { organization, project, environment } = owner;
  const key = process.env.TYXTER_API_KEY;
  const warnings = [
    ...(warning ? [warning] : []),
    ...(settings.length > 0
      ? [`The shell that started this login set ${settings.join(' and ')}. Set the same to use this sign-in here.`]
      : []),
    ...(key
      ? [
          `TYXTER_API_KEY is set, so that ${keyEnvironment(key)} key is used and not this sign-in. Remove it from this terminal and from the file that sets it: unset TYXTER_API_KEY`,
        ]
      : []),
  ];
  const next =
    environment.kind === 'sandbox'
      ? cliCommand(['listen', '--from-now', '--forward-to', 'http://localhost:3000/webhooks/tyxter'])
      : cliCommand(['auth', 'status']);
  if (json) {
    printJson({
      object: 'tyxter_cli_login',
      status: 'signed_in',
      environment: environment.kind,
      organization,
      project,
      warnings,
      next_command: next,
    });
    return;
  }
  console.log(
    `Signed in: this computer can use ${environment.kind} of project ${project.name} (${organization.name}). Next: ${next}`,
  );
  for (const line of warnings) console.error(line);
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value));
}

function expired(environment: EnvironmentKind): Error {
  return new Error(`The sign-in link expired. Run \`${loginCommand(environment)}\` again.`);
}

/** Undefined when the date comes first. */
async function before<T>(date: Date, work: Promise<T>): Promise<T | undefined> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      work,
      delay(Math.max(0, date.getTime() - Date.now()), undefined, { signal: timer.signal }).catch(
        () => undefined,
      ),
    ]);
  } finally {
    timer.abort();
  }
}
