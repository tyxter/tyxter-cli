import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';

import { type TyxterSignIn, writeSignIn } from 'tyxter/sign-in';

import { DEFAULT_API_URL, DEFAULT_APP_URL, type SignInChoice } from './args.js';
import { hasLocalBrowser, openBrowser } from './browser.js';
import { cliArgv, commandWords, EXAMPLE_FORWARD_URL, printedCommand } from './command.js';
import {
  keyEnvironment,
  readAccount,
  readReplaced,
  type SignInTarget,
  signInTarget,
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
import type { LoginFile, OAuthTokens, SignInOwner } from './schemas.js';

export interface LoginOptions extends SignInChoice {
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
  readonly json: boolean;
}

interface LoginResult {
  readonly owner: SignInOwner;
  /** Something the person should know that did not stop the login. */
  readonly warning?: string;
}

const START_TIMEOUT_MS = 30_000;
const CODE_ATTEMPTS = 3;

export async function runLogin(options: LoginOptions): Promise<void> {
  const target = signInTarget(options.environment, options);
  await prepareLoginDirectory();
  // Fails now, not after the approval, when this version may not write the sign-ins.
  await readReplaced(target);
  const codePage = options.noBrowser || !hasLocalBrowser();
  if (options.json || !hasTerminal()) {
    await (codePage ? printCodeLogin(target) : printBrowserLogin(target));
    return;
  }
  await (codePage ? codeLogin(target) : browserLogin(target));
}

function hasTerminal(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

async function browserLogin(target: SignInTarget): Promise<void> {
  const login = await startBrowserLogin(target);
  const opened = await openBrowser(login.approvalUrl);
  console.log(
    opened
      ? 'Approve the sign-in in your browser. If it did not open, use this link:'
      : 'Open this link on this computer to approve the sign-in:',
  );
  console.log(login.approvalUrl.href);
  console.log('For a browser on another computer, stop this and add --no-browser.');
  printResult(await login.finish(), false, login.target);
}

/** Asks for approval with the answer coming back to a port of this computer. */
async function startBrowserLogin(asked: SignInTarget) {
  const { apiUrl, environment } = asked;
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
  // The API names its dashboard; the one asked for was a guess.
  const target: SignInTarget = { ...asked, appUrl: approvalUrl.origin };
  const finish = async (): Promise<LoginResult> => {
    try {
      const answer = await before(expiresAt, callback.answer);
      if (!answer) throw expired(target);
      if ('error' in answer.result) {
        if (answer.result.error !== 'access_denied') {
          await answer.fail();
          throw new Error(`The sign-in failed. Run \`${printedCommand('login', target)}\` to try again.`);
        }
        await answer.redirect(`${target.appUrl}/oauth/cli/code?error=access_denied`);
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
      await answer.redirect(`${target.appUrl}/oauth/cli/done`);
      return await endReplaced(stored);
    } finally {
      await callback.close();
    }
  };
  return { target, approvalUrl, expiresAt, finish };
}

async function codeLogin(target: SignInTarget): Promise<void> {
  const login = await startCodeLogin(target);
  console.log('Open this link in any browser and approve the sign-in:');
  console.log(login.approvalUrl.href);
  for (let attempt = 1; ; attempt += 1) {
    const code = await askForCode(login.expiresAt, target);
    let tokens: OAuthTokens;
    try {
      tokens = await exchangePastedCode(target, login.verifier, code);
    } catch (error) {
      if (!(error instanceof RefusedCodeError) || attempt === CODE_ATTEMPTS) throw error;
      console.error(error.message);
      continue;
    }
    printResult(await endReplaced(await store(target, tokens)), false, target);
    return;
  }
}

function codePageUrl(target: SignInTarget): string {
  return `${target.appUrl}/oauth/cli/code`;
}

async function startCodeLogin(target: SignInTarget) {
  const { apiUrl, appUrl, environment } = target;
  const secrets = createLoginSecrets();
  const redirectUri = codePageUrl(target);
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
  return { verifier: secrets.verifier, approvalUrl, expiresAt };
}

/** The API gives one answer for a wrong and an expired code, which lives five minutes. */
class RefusedCodeError extends Error {
  constructor(target: SignInTarget) {
    super(
      `That code is wrong or expired. Copy it from the page again, or start over with \`${printedCommand('login', target, ['--no-browser'])}\`.`,
    );
  }
}

async function exchangePastedCode(
  target: SignInTarget,
  verifier: string,
  code: string,
): Promise<OAuthTokens> {
  const { apiUrl } = target;
  try {
    return await exchangeCode({ apiUrl, redirectUri: codePageUrl(target), verifier, code });
  } catch (error) {
    if (!(error instanceof OAuthError) || error.code !== 'invalid_grant') throw error;
    throw new RefusedCodeError(target);
  }
}

async function askForCode(expiresAt: Date, target: SignInTarget): Promise<string> {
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
      if (line === undefined) throw expired(target);
      if (line === null) throw new Error('Login canceled. Nothing changed on this computer.');
      if (line.trim()) return line.trim();
    }
  } finally {
    terminal.close();
  }
}

/** Leaves a process behind that waits for the browser, and prints how to follow it. */
async function printBrowserLogin(target: SignInTarget): Promise<void> {
  const id = createLoginId();
  const [node, ...cli] = cliArgv();
  const child = spawn(
    node!,
    [...cli, ...commandWords('login', target, ['--background', id])],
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
  const opened = await openBrowser(new URL(file.approval_url));
  const elsewhere = printedCommand('login', fileTarget(file), ['--no-browser']);
  printJson({
    object: 'tyxter_cli_login',
    status: file.status,
    environment: file.environment,
    approval_url: file.approval_url,
    browser_opened: opened,
    expires_at: file.expires_at,
    complete_command: printedCommand('login', target, ['--complete', id]),
    next_step: `Give the person approval_url and ask them to approve it on this computer. Then run complete_command: it waits for their decision and exits 0 when this computer is signed in, or 1 with the reason on stderr. If it is interrupted, run it again. If their browser is on another device, its answer cannot reach this computer: run \`${elsewhere}\` instead.`,
  });
}

/** What every state of a login's file says about it. */
function fileBase({ environment, profile, apiUrl, appUrl }: SignInTarget, expiresAt: Date) {
  const expires_at = expiresAt.toISOString();
  return { environment, profile, api_url: apiUrl, app_url: appUrl, expires_at };
}

function fileTarget({ environment, profile, api_url, app_url }: LoginFile): SignInTarget {
  return { environment, profile, apiUrl: api_url, appUrl: app_url };
}

/** The process that `printBrowserLogin` leaves behind. Its only output is the file. */
export async function runBackgroundLogin(options: LoginOptions, id: string): Promise<void> {
  let target = signInTarget(options.environment, options);
  let expiresAt = new Date(Date.now() + LOGIN_TTL_MS);
  try {
    const login = await startBrowserLogin(target);
    ({ target, expiresAt } = login);
    await writeLoginFile(id, {
      ...fileBase(target, expiresAt),
      status: 'waiting_for_approval',
      approval_url: login.approvalUrl.href,
      pid: process.pid,
    });
    const result = await login.finish();
    await writeLoginFile(id, { ...fileBase(target, expiresAt), status: 'signed_in', ...result });
  } catch (error) {
    await writeLoginFile(id, {
      ...fileBase(target, expiresAt),
      status: 'failed',
      message: errorMessage(error),
    });
  }
}

async function printCodeLogin(target: SignInTarget): Promise<void> {
  const { verifier, approvalUrl, expiresAt } = await startCodeLogin(target);
  const id = createLoginId();
  await writeLoginFile(id, { ...fileBase(target, expiresAt), status: 'waiting_for_code', verifier });
  printJson({
    object: 'tyxter_cli_login',
    status: 'waiting_for_code',
    environment: target.environment,
    approval_url: approvalUrl.href,
    browser_opened: false,
    expires_at: expiresAt.toISOString(),
    complete_command: printedCommand('login', target, ['--complete', id, '--code', 'CODE']),
    next_step:
      'Give the person approval_url and ask them to approve it in any browser and send you the code the page shows. Then run complete_command with that code in place of CODE: it exits 0 when this computer is signed in, or 1 with the reason on stderr.',
  });
}

/** Finishes a login that printed JSON. */
export async function completeLogin(options: CompleteLoginOptions): Promise<void> {
  const { id, code } = options;
  let file = await readLogin(id);
  const target = fileTarget(file);
  let result: LoginResult;
  if (file.status === 'waiting_for_code') {
    if (!code) {
      throw new Error('This login needs the code the approval page shows. Pass it with --code.');
    }
    if (Date.now() > Date.parse(file.expires_at)) {
      await removeLoginFile(id);
      throw expired(target);
    }
    // The file stays after a refusal, so a code that was copied badly can be sent again.
    const tokens = await exchangePastedCode(target, file.verifier, code);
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
          `The process that waited for the approval was stopped. Run \`${printedCommand('login', target, ['--no-browser'])}\` instead: it leaves nothing running.`,
        );
      }
    }
    await removeLoginFile(id);
    if (file.status === 'failed') throw new Error(file.message);
    if (file.status !== 'signed_in') throw new Error('The login ended early. Try again.');
    result = file;
  }
  printResult(result, options.json || !hasTerminal(), target);
}

async function readLogin(id: string): Promise<LoginFile> {
  const file = await readLoginFile(id);
  if (file) return file;
  const status = printedCommand('auth status', signInTarget('production'));
  throw new Error(
    `No login with id ${id} waits here. \`${status}\` shows whether this computer is signed in.`,
  );
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
  try {
    // In a container without an init process, one that ended stays in the list as a zombie.
    return !/^\d+ \(.*\) Z /s.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return true;
  }
}

interface StoredLogin {
  readonly owner: SignInOwner;
  readonly replaced: TyxterSignIn | null;
}

/** Checks and saves the new sign-in. One that cannot be used here is ended, not left behind. */
async function store(target: SignInTarget, tokens: OAuthTokens): Promise<StoredLogin> {
  const { apiUrl, appUrl, environment, profile } = target;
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
    const replaced = await readReplaced(target);
    await writeSignIn(
      {
        api_url: apiUrl,
        access_token: tokens.access_token,
        access_token_expires_at: new Date(receivedAt + tokens.expires_in * 1000).toISOString(),
        refresh_token: tokens.refresh_token,
        app_url: appUrl,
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

function printResult({ owner, warning }: LoginResult, json: boolean, target: SignInTarget): void {
  const { organization, project, environment } = owner;
  const key = process.env.TYXTER_API_KEY;
  const warnings = [
    ...(warning ? [warning] : []),
    ...(key
      ? [
          `TYXTER_API_KEY is set, so that ${keyEnvironment(key)} key is used and not this sign-in. Remove it from this terminal and from the file that sets it: unset TYXTER_API_KEY`,
        ]
      : []),
  ];
  const next =
    environment.kind === 'sandbox'
      ? printedCommand('listen', target, ['--from-now', '--forward-to', EXAMPLE_FORWARD_URL])
      : printedCommand('auth status', target);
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

function expired(target: SignInTarget): Error {
  return new Error(`The sign-in link expired. Run \`${printedCommand('login', target)}\` again.`);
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
