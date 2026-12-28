import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { readSignIn, writeSignIn } from 'tyxter/sign-in';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Each test starts the CLI several times, which is slow on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

type Person = 'approve' | 'deny' | 'wait';

interface FakeSignIn {
  readonly kind: 'sandbox' | 'production';
  access: string;
  refresh: string;
  revoked: boolean;
}

/** The API and the dashboard in one server, with a person who decides at once. */
async function startTyxter() {
  const requests: string[] = [];
  const authorizations: string[] = [];
  const signIns: FakeSignIn[] = [];
  const secrets: string[] = [];
  const pending = new Map<string, URLSearchParams>();
  const fake = {
    person: 'approve' as Person,
    /** Long enough that nothing renews, unless a test says otherwise. */
    expiresIn: 3600,
    organizationName: 'Loja Azul',
    /** Runs when the CLI reads the account, which is just before it saves. */
    beforeSave: async () => {},
    onRequest: async (_path: string) => {},
    /** A status and body to answer with instead. */
    instead: (_path: string, _form: URLSearchParams): [number, string] | undefined => undefined,
    /** The environment the server gives, whatever was asked. */
    givenKind: undefined as FakeSignIn['kind'] | undefined,
  };
  let url = '';
  let count = 0;

  const issue = (signIn: FakeSignIn) => {
    count += 1;
    const live = signIn.kind === 'production' ? 'live' : 'sandbox';
    signIn.access = `tyxter_at_${live}_secret${count}`;
    signIn.refresh = `tyxter_rt_secret${count}`;
    secrets.push(signIn.access, signIn.refresh);
    return {
      token_type: 'Bearer', access_token: signIn.access, refresh_token: signIn.refresh,
      expires_in: fake.expiresIn, scope: 'messages:read',
    };
  };
  /** Where the page sends the browser once the person decided. */
  const decide = (requestId: string, decision: Person = fake.person): string => {
    const query = pending.get(requestId)!;
    const back = new URL(query.get('redirect_uri')!);
    if (decision === 'approve') {
      const code = `cli_code_secret_${requestId}`;
      secrets.push(code);
      back.searchParams.set('code', code);
    } else back.searchParams.set('error', 'access_denied');
    back.searchParams.set('state', query.get('state')!);
    back.searchParams.set('iss', query.get('issuer')!);
    return back.href;
  };

  const answer = async (request: IncomingMessage, response: ServerResponse) => {
    const target = new URL(request.url ?? '/', url);
    const { pathname, searchParams: query } = target;
    /** The name this server was called by. */
    const self = `http://${request.headers.host}`;
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
    const form = new URLSearchParams(Buffer.concat(chunks).toString());
    requests.push(`${request.method} ${pathname}${pathname === '/oauth/cli/code' ? target.search : ''}`);
    const token = request.headers.authorization?.replace('Bearer ', '');
    if (token) authorizations.push(token);
    await fake.onRequest(pathname);
    const json = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    };
    const redirect = (location: string) => response.writeHead(302, { location }).end();
    const instead = fake.instead(pathname, form);
    if (instead) {
      response.writeHead(instead[0]).end(instead[1]);
      return;
    }
    const holder = signIns.find((one) => one.access === token && !one.revoked);

    if (pathname === '/oauth/authorize') {
      const back = query.get('redirect_uri') ?? '';
      const accepted =
        query.get('client_id') === 'tyxter-cli' && query.get('response_type') === 'code' &&
        query.get('code_challenge_method') === 'S256' && query.get('resource') === `${self}/v1` &&
        !query.has('scope') && Boolean(query.get('machine_name')) &&
        (/^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(back) || back === `${url}/oauth/cli/code`);
      if (!accepted) {
        json(400, { error: 'invalid_request', error_description: 'redirect_uri \u001b[31mis wrong.' });
        return;
      }
      const requestId = `cli_req_${pending.size + 1}`;
      pending.set(requestId, query);
      secrets.push(query.get('state')!);
      query.set('issuer', self);
      redirect(`${url}/oauth/cli/consent?request_id=${requestId}`);
    } else if (pathname === '/oauth/cli/consent') {
      if (fake.person === 'wait') response.end('Connect this computer?');
      else redirect(decide(query.get('request_id')!));
    } else if (pathname === '/oauth/token' && form.get('grant_type') === 'refresh_token') {
      const signIn = signIns.find((one) => one.refresh === form.get('refresh_token'));
      if (!signIn || signIn.revoked) json(400, { error: 'invalid_grant' });
      else json(200, issue(signIn));
    } else if (pathname === '/oauth/token') {
      const requestId = (form.get('code') ?? '').replace('cli_code_secret_', '');
      const asked = pending.get(requestId);
      const verifier = form.get('code_verifier') ?? '';
      secrets.push(verifier);
      if (
        !asked || asked.get('redirect_uri') !== form.get('redirect_uri') ||
        asked.get('code_challenge') !== createHash('sha256').update(verifier).digest('base64url')
      ) {
        json(400, { error: 'invalid_grant', error_description: 'The sign-in code is invalid or expired.' });
        return;
      }
      pending.delete(requestId);
      const kind = fake.givenKind ?? (asked.get('environment') === 'sandbox' ? 'sandbox' : 'production');
      const signIn: FakeSignIn = { kind, access: '', refresh: '', revoked: false };
      signIns.push(signIn);
      json(200, issue(signIn));
    } else if (pathname === '/oauth/revoke') {
      const signIn = signIns.find((one) => [one.access, one.refresh].includes(form.get('token')!));
      if (signIn) signIn.revoked = true;
      json(200, {});
    } else if (!pathname.startsWith('/v1/')) {
      response.end('A dashboard page');
    } else if (!holder && !token?.startsWith('tx_')) {
      json(401, { error: { code: 'sign_in_token_invalid', message: 'Run tyxter login.' } });
    } else if (pathname === '/v1/account') {
      await fake.beforeSave();
      const kind = holder?.kind ?? 'sandbox';
      json(200, {
        object: 'account_profile',
        organization: { id: 'org_1', name: fake.organizationName },
        project: { id: 'prj_1', name: 'Loja online' },
        environment: { id: `env_${kind}`, kind, name: kind },
        api_key: { name: holder ? 'Tyxter CLI (laptop)' : 'Local tests', key_prefix: 'tx_part', expires_at: null },
      });
    } else if (pathname === '/v1/webhook-events/listen-sessions' || request.method === 'DELETE') {
      json(200, {
        id: 'wls_1', object: 'webhook_listen_session', environment: 'production',
        status: request.method === 'DELETE' ? 'disabled' : 'active',
        expires_at: new Date(Date.now() + 60_000).toISOString(), disabled_at: null,
        created_at: new Date().toISOString(), trace_id: 'trc_1',
        poll_endpoint: '/v1/webhook-events/listen',
        retrieve_endpoint: '/v1/webhook-events/listen/:outbox_event_id',
      });
    } else {
      json(200, {
        object: 'webhook_event_listen', data: [{ id: 'out_1', type: 'message.received', payload: {} }],
        has_more: false, next_cursor: 'cur_1',
      });
    }
  };
  const server = createServer((request, response) => {
    answer(request, response).catch((error: unknown) => response.writeHead(500).end(String(error)));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server port');
  url = `http://127.0.0.1:${address.port}`;
  return Object.assign(fake, {
    url, requests, authorizations, signIns, secrets, decide,
    /** The answer address of the only login that waits. */
    waiting: () => {
      const [requestId, query] = [...pending.entries()].at(-1)!;
      return { requestId, redirectUri: query.get('redirect_uri')! };
    },
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  });
}

let tyxter: Awaited<ReturnType<typeof startTyxter>>;
let home: string;
let config: string;
/** Everything the CLI printed in the test. */
let printed: string;
let children: ReturnType<typeof spawn>[];

beforeEach(async () => {
  tyxter = await startTyxter();
  home = await mkdtemp(join(tmpdir(), 'tyxter-login-'));
  config = join(home, 'config');
  printed = '';
  children = [];
  vi.stubEnv('TYXTER_CONFIG_DIR', config);
  vi.stubEnv('TYXTER_PROFILE', '');
  // The programs the CLI opens a browser with, following redirects as one does.
  await mkdir(join(home, 'bin'));
  for (const name of ['xdg-open', 'open']) {
    const file = join(home, 'bin', name);
    await writeFile(file, [
      `#!${process.execPath}`,
      "const { writeFileSync } = require('node:fs');",
      'fetch(process.argv[2]).then(async (page) =>',
      `  writeFileSync(${JSON.stringify(join(home, 'browser'))}, page.status + ' ' + await page.text()));`,
    ].join('\n'));
    await chmod(file, 0o755);
  }
});

afterEach(async () => {
  for (const child of children) child.kill('SIGKILL');
  vi.unstubAllEnvs();
  await tyxter.close();
  await rm(home, { recursive: true, force: true });
});

const cli = [process.execPath, '--import', 'tsx', 'src/main.ts'];
const environment = (extra: Record<string, string> = {}) => ({
  PATH: `${join(home, 'bin')}:${process.env.PATH}`, HOME: home, DISPLAY: ':99',
  TYXTER_CONFIG_DIR: config, TYXTER_API_URL: tyxter.url, TYXTER_APP_URL: tyxter.url,
  TYXTER_CLI_STATE_DIR: join(home, 'state'), ...extra,
});

function start(command: string[], env: Record<string, string> = {}, shell = environment(env)) {
  const child = spawn(command[0]!, command.slice(1), {
    env: shell, stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.push(child);
  const output = { stdout: '', stderr: '' };
  child.stdout.on('data', (chunk) => { output.stdout += chunk; printed += chunk; });
  child.stderr.on('data', (chunk) => { output.stderr += chunk; printed += chunk; });
  const exit = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) =>
    child.on('close', (code) => resolve({ code, ...output })));
  return { child, output, exit };
}

const run = (args: string[], env?: Record<string, string>) => start([...cli, ...args], env).exit;
/** In a terminal of its own, as a person runs it. */
const terminal = (args: string[], env?: Record<string, string>) =>
  start(['script', '-qefc', [...cli, ...args].map((word) => `'${word}'`).join(' '), '/dev/null'], env);
const browserPage = () => vi.waitFor(() => readFile(join(home, 'browser'), 'utf8'), 5000);
/** Without a terminal, as an agent runs it: that alone selects JSON. */
const login = async (args: string[] = [], env?: Record<string, string>) => {
  const started = await run(['login', ...args], env);
  expect(started, started.stderr).toMatchObject({ code: 0, stderr: '' });
  return JSON.parse(started.stdout) as Record<string, string>;
};
/** Runs the printed command as it is, in a shell. */
const complete = (started: Record<string, string>, env?: Record<string, string>, code = '') =>
  start(['sh', '-c', started.complete_command!.replace('CODE', code)], env).exit;
const signedIn = async (args: string[] = []) => {
  const done = await complete(await login(args));
  expect(done, done.stderr).toMatchObject({ code: 0 });
};
const loginFiles = async () => (await readdir(config)).filter((name) => name !== 'credentials.json');

function expectNoSecrets(text = printed) {
  expect(tyxter.secrets.length).toBeGreaterThan(0);
  for (const secret of tyxter.secrets) expect(text).not.toContain(secret);
}

// `script` gives a process a terminal, and takes these options on Linux only.
describe.skipIf(process.platform !== 'linux')('tyxter login in a terminal', () => {
  it('signs in through the browser with nothing to type', async () => {
    const { code, stdout } = await terminal(['login']).exit;
    expect(code, stdout).toBe(0);
    expect(stdout).toContain(`${tyxter.url}/oauth/cli/consent?request_id=cli_req_1`);
    expect(stdout).toMatch(/production of project Loja online \(Loja Azul\)\. Next: .*auth status/);
    expect(await browserPage()).toBe('200 A dashboard page');
    expect(tyxter.requests.slice(0, 5)).toEqual([
      'GET /oauth/authorize', 'GET /oauth/cli/consent', 'POST /oauth/token', 'GET /v1/account',
      'GET /oauth/cli/done',
    ]);
    expect(await readSignIn('default')).toMatchObject({
      api_url: tyxter.url, access_token: tyxter.signIns[0]!.access,
      project: { id: 'prj_1', name: 'Loja online' }, environment: { kind: 'production' },
    });
    expect((await stat(join(config, 'credentials.json'))).mode & 0o777).toBe(0o600);
    expectNoSecrets();
  });

  it('says no when the person denies, in the terminal and in the browser', async () => {
    tyxter.person = 'deny';
    const { code, stdout } = await terminal(['login']).exit;
    expect(code).toBe(1);
    expect(stdout).toContain('The sign-in was denied.');
    await browserPage();
    expect(tyxter.requests).toContain('GET /oauth/cli/code?error=access_denied');
    expect(tyxter.requests).not.toContain('POST /oauth/token');
    expect(await readSignIn('default')).toBeNull();
  });

  it('asks for the code over SSH, again after a wrong one, and warns about a key', async () => {
    const { child, output, exit } = terminal(['login', '--sandbox'], {
      SSH_CONNECTION: '10.0.0.1 1 10.0.0.2 22', TYXTER_API_KEY: 'tx_sandbox_mine',
    });
    await vi.waitFor(() => expect(output.stdout).toContain('Paste the code'), 5000);
    child.stdin!.write('cli_code_wrong\n');
    await vi.waitFor(() => expect(output.stdout).toContain('wrong or expired'), 5000);
    const page = new URL(tyxter.decide(tyxter.waiting().requestId));
    expect(`${page.origin}${page.pathname}`).toBe(`${tyxter.url}/oauth/cli/code`);
    child.stdin!.write(`${page.searchParams.get('code')}\n`);
    const { code, stdout } = await exit;
    expect(code, stdout).toBe(0);
    expect(stdout).toContain('TYXTER_API_KEY is set, so that sandbox key is used');
    expect(stdout).toContain('unset TYXTER_API_KEY');
    expect(stdout).not.toContain('tx_sandbox_mine');
    expect(tyxter.requests).not.toContain('GET /oauth/cli/consent');
    expect(await readSignIn('sandbox')).toMatchObject({ environment: { kind: 'sandbox' } });
    expect(await readSignIn('default')).toBeNull();
  });

  it('prints JSON there too when asked', async () => {
    const { code, stdout } = await terminal(['login', '--json', '--no-browser']).exit;
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ status: 'waiting_for_code' });
  });
});

describe('tyxter login for an agent', () => {
  it('finishes from the printed JSON, also when the approval came first', async () => {
    const started = await login(['--sandbox']);
    expect(started).toMatchObject({
      object: 'tyxter_cli_login', status: 'waiting_for_approval', environment: 'sandbox',
      approval_url: `${tyxter.url}/oauth/cli/consent?request_id=cli_req_1`, browser_opened: true,
      next_step: expect.stringContaining('complete_command'),
    });
    // The answer cannot come back from a browser on another device.
    expect(started.next_step).toMatch(/another device.*login --no-browser --sandbox /);
    expect(started.next_step).toContain(`--api-url ${tyxter.url} --app-url ${tyxter.url}`);
    expect(Date.parse(started.expires_at!) - Date.now()).toBeGreaterThan(14 * 60_000);
    expect(await browserPage()).toBe('200 A dashboard page');
    expect(tyxter.requests.at(-1)).toBe('GET /oauth/cli/done');

    const done = await complete(started);
    expect(done, done.stderr).toMatchObject({ code: 0, stderr: '' });
    expect(JSON.parse(done.stdout)).toMatchObject({
      status: 'signed_in', environment: 'sandbox', organization: { name: 'Loja Azul' },
      project: { name: 'Loja online' }, warnings: [],
      next_command: expect.stringContaining('listen --from-now'),
    });
    expect(await readSignIn('sandbox')).toMatchObject({ api_url: tyxter.url });
    expect(await loginFiles()).toEqual([]);
    expectNoSecrets();
  });

  it('waits for the one answer that carries its state and issuer', async () => {
    tyxter.person = 'wait';
    const started = await login();
    const [file] = await loginFiles();
    expect((await stat(join(config, file!))).mode & 0o777).toBe(0o600);
    const waiting = JSON.parse(await readFile(join(config, file!), 'utf8')) as { pid: number };
    if (process.platform === 'linux') {
      expectNoSecrets(await readFile(`/proc/${waiting.pid}/cmdline`, 'utf8'));
    }
    const finishing = complete(started);

    const { requestId } = tyxter.waiting();
    const right = tyxter.decide(requestId, 'approve');
    const change = (name: string, value: string | null) => {
      const url = new URL(right);
      if (value === null) url.searchParams.delete(name);
      else url.searchParams.set(name, value);
      return url;
    };
    const status = async (url: URL | string, init?: RequestInit) =>
      (await fetch(url, { redirect: 'manual', ...init })).status;
    expect(await status(new URL('/favicon.ico', right))).toBe(404);
    expect(await status(right, { method: 'POST' })).toBe(404);
    expect(await status(change('state', 'another'))).toBe(400);
    expect(await status(change('state', null))).toBe(400);
    expect(await status(change('iss', 'https://api.example.test'))).toBe(400);
    expect(await status(change('iss', null))).toBe(400);
    expect(await status(change('code', null))).toBe(400);
    expect(tyxter.requests).not.toContain('POST /oauth/token');

    const page = await fetch(right, { redirect: 'manual' });
    expect(page.status).toBe(302);
    expect(page.headers.get('location')).toBe(`${tyxter.url}/oauth/cli/done`);
    expect((await finishing).code).toBe(0);
    await expect(fetch(right)).rejects.toThrow();
    expectNoSecrets();
  });

  it('reports a denial and leaves nothing behind', async () => {
    tyxter.person = 'deny';
    const done = await complete(await login());
    expect(done).toMatchObject({ code: 1, stdout: '' });
    expect(done.stderr).toContain('The sign-in was denied.');
    expect(await loginFiles()).toEqual([]);
  });

  it('finishes with a pasted code, and keeps the login after a wrong one', async () => {
    const started = await login(['--no-browser']);
    expect(started).toMatchObject({ status: 'waiting_for_code', browser_opened: false });
    const [file] = await loginFiles();
    expect((await stat(join(config, file!))).mode & 0o777).toBe(0o600);
    const page = new URL(tyxter.decide(tyxter.waiting().requestId, 'approve'));

    const refused = await complete(started, {}, 'cli_code_wrong');
    expect(refused).toMatchObject({ code: 1, stdout: '' });
    expect(refused.stderr).toMatch(/wrong or expired.*Copy it.*start over with .*login/);
    const done = await complete(started, {}, page.searchParams.get('code')!);
    expect(done, done.stderr).toMatchObject({ code: 0 });
    expect(await readSignIn('default')).toMatchObject({ environment: { kind: 'production' } });
    expect(await loginFiles()).toEqual([]);
    expectNoSecrets();

    const again = await complete(started, {}, 'cli_code_wrong');
    expect(again.code).toBe(1);
    expect(again.stderr).toContain('auth status');
  });

  it('says so when the process that waited is gone', async () => {
    tyxter.person = 'wait';
    const started = await login();
    const [file] = await loginFiles();
    const { pid } = JSON.parse(await readFile(join(config, file!), 'utf8')) as { pid: number };
    process.kill(pid, 'SIGKILL');
    const done = await complete(started);
    expect(done.code).toBe(1);
    expect(done.stderr).toContain('--no-browser');
    expect(await loginFiles()).toEqual([]);
  });

  it('shows a refused request without the characters that restyle a terminal', async () => {
    const refused = await run(['login', '--no-browser', '--app-url', 'http://127.0.0.1:1']);
    expect(refused).toMatchObject({ code: 1, stdout: '' });
    expect(refused.stderr).toContain('redirect_uri [31mis wrong. (invalid_request)');
    expect(refused.stderr).not.toContain('--app-url');
    const noDashboard = await run(['login', '--no-browser'], { TYXTER_APP_URL: '' });
    expect(noDashboard.stderr).toContain('--app-url');
    const background = await run(['login', '--json', '--api-url', 'http://127.0.0.1:1']);
    expect(background).toMatchObject({ code: 1, stdout: '' });
    expect(background.stderr).toContain('Could not reach the Tyxter API at http://127.0.0.1:1');
  });

  it('never tells the browser it worked when the sign-in could not be saved', async () => {
    const started = await login();
    await browserPage();
    await complete(started);
    await rm(join(home, 'browser'));
    tyxter.requests.length = 0;
    // The directory of the sign-ins becomes a file, which stops every user, root too.
    tyxter.beforeSave = async () => {
      await rm(config, { recursive: true, force: true });
      await writeFile(config, '');
    };
    await run(['login', '--json']);
    expect(await browserPage()).toBe('500 Go back to your terminal.');
    expect(tyxter.requests).not.toContain('GET /oauth/cli/done');
    await vi.waitFor(() => expect(tyxter.signIns[1]).toMatchObject({ revoked: true }));
  });
});

describe('what a login replaces', () => {
  it('is the profile it started with, also when another shell finishes it', async () => {
    await signedIn();
    const before = await readSignIn('default');
    const started = await login(['--no-browser'], { TYXTER_PROFILE: 'work' });
    const code = new URL(tyxter.decide(tyxter.waiting().requestId)).searchParams.get('code')!;
    const done = await complete(started, { TYXTER_CONFIG_DIR: '', TYXTER_API_URL: '' }, code);
    expect(done, done.stderr).toMatchObject({ code: 0 });
    expect(JSON.parse(done.stdout)).toMatchObject({ warnings: [] });
    expect(await readSignIn('default')).toEqual(before);
    expect(await readSignIn('work')).toMatchObject({ access_token: tyxter.signIns[1]!.access });
    expect(tyxter.signIns.map((one) => one.revoked)).toEqual([false, false]);

    const browser = await login([], { TYXTER_PROFILE: 'work' });
    expect(await complete(browser, { TYXTER_CONFIG_DIR: '' })).toMatchObject({ code: 0 });
    expect(tyxter.signIns.map((one) => one.revoked)).toEqual([false, true, false]);
  });

  it('may be a damaged file, but never one that a newer version wrote', async () => {
    await mkdir(config);
    const file = join(config, 'credentials.json');
    await writeFile(file, '{"version":');
    const other = await run(['checkpoint']);
    expect(other.code).toBe(1);
    expect(other.stderr).toMatch(/damaged.*login/);
    await signedIn();
    expect(await readSignIn('default')).toMatchObject({ api_url: tyxter.url });

    const newer = JSON.stringify({ version: 2, sign_ins: {} });
    await writeFile(file, newer);
    tyxter.requests.length = 0;
    const refused = await run(['login']);
    expect(refused).toMatchObject({ code: 1, stdout: '' });
    expect(refused.stderr).toContain('newer version');
    expect(await readFile(file, 'utf8')).toBe(newer);
    expect(tyxter.requests).toEqual([]);
  });

  it('is nothing when the server gives the other environment', async () => {
    tyxter.givenKind = 'production';
    const done = await complete(await login(['--sandbox']));
    expect(done.code).toBe(1);
    expect(done.stderr).toContain('not for sandbox');
    expect(await readSignIn('sandbox')).toBeNull();
    expect(tyxter.signIns).toMatchObject([{ revoked: true }]);
  });
});

describe('a stored sign-in', () => {
  it('replaces the one before it and ends that one after the new one is saved', async () => {
    await signedIn();
    const storedAtRevoke: (string | undefined)[] = [];
    tyxter.onRequest = async (path) => {
      if (path !== '/oauth/revoke') return;
      storedAtRevoke.push((await readSignIn('default'))?.access_token);
    };
    await signedIn();
    expect(tyxter.signIns.map((one) => one.revoked)).toEqual([true, false]);
    expect(storedAtRevoke).toEqual([tyxter.signIns[1]!.access]);
    // Another environment is another sign-in.
    await signedIn(['--sandbox']);
    expect(tyxter.signIns.map((one) => one.revoked)).toEqual([true, false, false]);
  });

  it('is ended by logout, and removed from this computer when the server is away', async () => {
    await signedIn();
    await signedIn(['--sandbox']);
    const out = await run(['logout', '--sandbox']);
    expect(out).toMatchObject({ code: 0, stderr: '' });
    expect(tyxter.signIns.map((one) => one.revoked)).toEqual([false, true]);
    expect(await readSignIn('sandbox')).toBeNull();

    await writeSignIn({ ...(await readSignIn('default'))!, api_url: 'http://127.0.0.1:1' }, 'default');
    const offline = await run(['logout']);
    expect(offline.code).toBe(0);
    expect(offline.stdout).toContain('the production sign-in was removed from this computer');
    expect(offline.stderr).toContain('could not be ended on the server');
    expect(await readSignIn('default')).toBeNull();
    expect((await run(['logout'])).stdout).toContain('There is no production sign-in');
    expectNoSecrets();
  });

  it('serves every command without a key, and a key wins over it', async () => {
    const hook = ['--forward-to', `${tyxter.url}/hook`];
    const missing = await run(['checkpoint']);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toMatch(/No sandbox credentials\. Run .*login --sandbox/);
    expect((await run(['listen', 'prod', ...hook])).stderr).toMatch(/No production credentials\. Run .*login --config-dir/);

    await signedIn(['--sandbox']);
    await signedIn();
    const [sandbox, production] = tyxter.signIns;
    tyxter.authorizations.length = 0;
    expect((await run(['listen', '--once', '--from-now', ...hook])).code).toBe(0);
    expect(tyxter.authorizations).toEqual([sandbox!.access, sandbox!.access]);
    tyxter.authorizations.length = 0;
    expect((await run(['listen', 'prod', '--once', ...hook])).code).toBe(0);
    // Open the session, poll and close it. The forward to the local app has no token.
    expect(tyxter.authorizations).toEqual(Array(3).fill(production!.access));
    tyxter.authorizations.length = 0;
    expect((await run(['checkpoint'], { TYXTER_API_KEY: 'tx_sandbox_mine' })).code).toBe(0);
    expect(tyxter.authorizations).toEqual(['tx_sandbox_mine']);

    const wrong = await run(['checkpoint'], { TYXTER_PROFILE: 'default' });
    expect(wrong.stderr).toContain('only supports a sandbox sign-in');
    const elsewhere = await run(['checkpoint', '--api-url', 'http://127.0.0.1:1']);
    expect(elsewhere.stderr).toContain('is never sent to http://127.0.0.1:1');
    expectNoSecrets();
  });

  it('keeps listen running across a renewal and a refused token', async () => {
    // The SDK renews five minutes before the end, so this one is due after a second.
    tyxter.expiresIn = 301;
    await signedIn(['--sandbox']);
    tyxter.authorizations.length = 0;
    let refusals = 0;
    tyxter.instead = (_path, form) => {
      if (form.get('grant_type') !== 'refresh_token') return undefined;
      refusals += 1;
      return [503, ''];
    };
    const { child, output, exit } = start([
      ...cli, 'listen', '--json', '--forward-to', `${tyxter.url}/hook`,
      '--poll-interval-ms', '50', '--max-poll-interval-ms', '50',
    ]);
    const tokens = () => [...new Set(tyxter.authorizations)];
    // An API that cannot renew now does not end a token that still works.
    await vi.waitFor(() => expect(refusals).toBeGreaterThan(3), 8000);
    expect(tokens()).toEqual(['tyxter_at_sandbox_secret1']);
    tyxter.instead = () => undefined;
    await vi.waitFor(() => expect(tokens()[1]).toBe('tyxter_at_sandbox_secret2'), 8000);

    // The server refuses the token before its time.
    tyxter.expiresIn = 3600;
    const signIn = tyxter.signIns[0]!;
    signIn.access = 'none';
    await vi.waitFor(() => expect(signIn.access).not.toBe('none'), 8000);
    const batches = () => output.stdout.split('tyxter_cli_listen_batch').length;
    const before = batches();
    await vi.waitFor(() => expect(batches()).toBeGreaterThan(before + 2), 8000);
    child.kill('SIGINT');
    expect(await exit).toMatchObject({ code: 0, stderr: '' });

    signIn.revoked = true;
    const ended = await run(['checkpoint']);
    expect(ended.code).toBe(1);
    expect(ended.stderr).toMatch(/sandbox sign-in on this computer has ended\. Run .*login --sandbox/);
    expectNoSecrets();
  });

  it('is what the messages of a command name', async () => {
    await signedIn(['--sandbox']);
    tyxter.instead = (path) => path !== '/v1/webhook-events/listen' ? undefined : [200, JSON.stringify({
      object: 'webhook_event_listen', has_more: false, next_cursor: 'cur_1',
      data: [{ id: 'out_1', type: 'message.received', payload: { environment: 'production' } }],
    })];
    const listen = await run(['listen', '--once', '--forward-to', `${tyxter.url}/hook`]);
    expect(listen.stderr).toContain('This sandbox sign-in reads your production environment');
    tyxter.instead = (path) => path.startsWith('/v1/') ? [500, 'one\u001b[2J\ntwo\u009b'] : undefined;
    const failed = await run(['checkpoint']);
    expect(failed.stderr).toContain('one[2J\ntwo\n');
  });

  it('stops a command when another login puts a different project in its place', async () => {
    await signedIn(['--sandbox']);
    const { exit, output } = start([
      ...cli, 'listen', '--json', '--forward-to', `${tyxter.url}/hook`,
      '--poll-interval-ms', '50', '--max-poll-interval-ms', '50',
    ]);
    await vi.waitFor(() => expect(output.stdout).toContain('tyxter_cli_listen_batch'), 5000);
    const stored = (await readSignIn('sandbox'))!;
    await writeSignIn({ ...stored, environment: { id: 'env_other', kind: 'sandbox' } }, 'sandbox');
    const { code, stderr } = await exit;
    expect(code).toBe(1);
    expect(stderr).toContain('replaced by one for another project');
  });

  it('prints its token alone, and shows the credentials without a secret', async () => {
    tyxter.organizationName = 'Loja\u001b[2J Azul';
    expect((await run(['auth', 'status'])).code).toBe(1);
    await signedIn();
    await signedIn(['--sandbox']);
    expectNoSecrets();
    const token = await run(['auth', 'token', '--sandbox']);
    expect(token).toEqual({ code: 0, stdout: `${tyxter.signIns[1]!.access}\n`, stderr: '' });

    printed = '';
    const both = await run(['auth', 'status', '--json']);
    expect(both.code).toBe(0);
    expect(JSON.parse(both.stdout)).toMatchObject({
      ok: true, in_use: 'sign_in', api_key: null,
      sign_ins: [
        { profile: 'default', environment: 'production', in_use: true, status: 'active' },
        {
          profile: 'sandbox', environment: 'sandbox', in_use: true, status: 'active',
          organization: { name: 'Loja[2J Azul' }, project: { name: 'Loja online' },
        },
      ],
    });
    tyxter.signIns[1]!.revoked = true;
    const key = await run(['auth', 'status'], { TYXTER_API_KEY: 'tx_sandbox_mine' });
    expect(key.code).toBe(0);
    expect(key.stdout).toContain('In use: TYXTER_API_KEY. TYXTER_API_KEY is set.');
    expect(key.stdout).toContain('Sign-in in profile default: works, not in use');
    expect(key.stdout).toContain('Sign-in in profile sandbox: ended, not in use');
    expect(printed).not.toMatch(/tx_sandbox_mine|tx_part|\u001b/);
    expectNoSecrets();
  });
});

// Without a display only Linux takes the flow that needs no browser.
describe.skipIf(process.platform !== 'linux')('every command the CLI prints', () => {
  /** Would run a program if a shell read it, and does not end the quotes around it. */
  const profile = "work's $(touch pwned)";
  const program = [process.execPath, '--import', 'tsx', resolve('src/main.ts')].join(' ');

  /** Fields of a JSON line, words between backticks, or the end of a line. */
  function commandsIn(output: string): string[] {
    const found: string[] = [];
    const read = (value: unknown): void => {
      if (typeof value === 'object' && value) return Object.values(value).forEach(read);
      if (typeof value !== 'string') return;
      const parts = value.startsWith(program)
        ? [value]
        : [...value.matchAll(/`([^`]+)`|(?:Next|replay with): (.+)/g)].map((match) => match[1] ?? match[2]!);
      found.push(...parts.filter((part) => part.startsWith(program)));
    };
    for (const line of output.split(/\r?\n/)) {
      let value: unknown = line;
      try { value = JSON.parse(line); } catch { /* A line of text. */ }
      read(value);
    }
    expect(found, output).toHaveLength(output.split(program).length - 1);
    return found;
  }

  it('acts on the sign-in it is about, from a shell without any variable', async () => {
    config = join(home, 'my config');
    vi.stubEnv('TYXTER_CONFIG_DIR', config);
    const mine = { TYXTER_PROFILE: profile };
    const bare = { HOME: home, TYXTER_CLI_STATE_DIR: join(home, 'state') };
    const hook = ['--forward-to', 'http://127.0.0.1:1/hook'];
    const page = (events: unknown[]) => JSON.stringify({
      object: 'webhook_event_listen', data: events, has_more: false, next_cursor: 'cur_1',
    });
    let events: unknown[] = [];
    const ended: string[] = [];
    tyxter.instead = (path, form) => {
      if (path === '/oauth/revoke') ended.push(form.get('token')!);
      if (path === '/v1/webhook-events/listen') return [200, page(events)];
      if (path === '/v1/sandbox/inbound-messages') return [400, '{"error":{"code":"dry_run_unsupported"}}'];
      return undefined;
    };

    // Sign-ins that a command without its flags would find, in both directories.
    const signIn = (kind: FakeSignIn['kind'], name: string) => ({
      api_url: tyxter.url, app_url: tyxter.url, refresh_token: `tyxter_rt_${name}`,
      access_token: `tyxter_at_${kind === 'production' ? 'live' : 'sandbox'}_${name}`,
      access_token_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      organization: { id: 'org_1', name: 'O' }, project: { id: 'prj_1', name: 'P' },
      environment: { id: `env_${kind}`, kind },
    });
    const directories = [config, join(home, '.config', 'tyxter')];
    const others = async () => {
      const found = [];
      for (const directory of directories) {
        vi.stubEnv('TYXTER_CONFIG_DIR', directory);
        found.push(await readSignIn('default'), await readSignIn('sandbox'));
      }
      vi.stubEnv('TYXTER_CONFIG_DIR', config);
      return found;
    };
    for (const directory of directories) {
      vi.stubEnv('TYXTER_CONFIG_DIR', directory);
      await writeSignIn(signIn('production', 'other'), 'default');
      await writeSignIn(signIn('sandbox', 'other'), 'sandbox');
    }
    const untouched = await others();

    /** What the profile holds before a scenario. */
    const hold = async (kind: FakeSignIn['kind'], name: string) => {
      const held = signIn(kind, name);
      tyxter.signIns.push({ kind, access: held.access_token, refresh: held.refresh_token, revoked: false });
      await writeSignIn(held, profile);
    };
    const fileOf = (command: string) => {
      const id = /--complete ([0-9a-f]{16})/.exec(command)![1];
      return join(config, `login-${id}.json`);
    };
    const field = (output: string, name: string) =>
      (JSON.parse(output) as Record<string, string>)[name]!;

    /** Runs a command in the bare shell and checks what it acted on. Returns what it printed. */
    const act = async (command: string): Promise<string> => {
      const words = command.slice(program.length + 1);
      tyxter.authorizations.length = 0;
      let ready = command;
      if (words.includes(' --code CODE')) {
        const url = new URL(tyxter.decide(tyxter.waiting().requestId, 'approve'));
        ready = command.replace('--code CODE', `--code ${url.searchParams.get('code')}`);
      }
      const { child, output, exit } = start(['/bin/sh', '-c', `exec ${ready}`], {}, bare as never);
      if (/^(?:listen|events)/.test(words)) {
        await vi.waitFor(() => expect(tyxter.authorizations, output.stderr).not.toEqual([]), 5000);
        child.kill('SIGINT');
      }
      const done = await exit;
      if (words.startsWith('login --complete')) {
        expect(done, done.stderr).toMatchObject({ code: 0 });
        expect(await readSignIn(profile)).toMatchObject({
          access_token: tyxter.signIns.at(-1)!.access, api_url: tyxter.url, app_url: tyxter.url,
        });
      } else if (words.startsWith('login')) {
        expect(done, done.stderr).toMatchObject({ code: 0 });
        const file = await readFile(fileOf(field(done.stdout, 'complete_command')), 'utf8');
        expect(JSON.parse(file)).toMatchObject({
          profile, environment: words.includes('--sandbox') ? 'sandbox' : 'production',
        });
      } else if (words.startsWith('auth status')) {
        expect(done.stdout).toContain('$(touch pwned)');
      } else {
        const { access_token } = (await readSignIn(profile))!;
        expect([...new Set(tyxter.authorizations)], words).toEqual([access_token]);
      }
      return done.stdout + done.stderr;
    };

    const seen = new Set<string>();
    /** Runs the commands of an output, then those that they print, until none is new. */
    const follow = async (output: string, scenario: string) => {
      const waiting = commandsIn(output);
      expect(waiting, `${scenario}: ${output}`).not.toEqual([]);
      for (let command = waiting.shift(); command; command = waiting.shift()) {
        const kind = command.slice(program.length + 1).replace(/[0-9a-f]{16}/, 'ID');
        if (seen.has(kind)) continue;
        seen.add(kind);
        waiting.push(...commandsIn(await act(command)));
      }
      expect(await others(), scenario).toEqual(untouched);
    };
    const all = ({ stdout, stderr }: { stdout: string; stderr: string }) => stdout + stderr;
    const say = async (args: string[], env = {}) => all(await run(args, { ...mine, ...env }));

    for (const args of [
      ['checkpoint'], ['listen', 'prod', ...hook], ['auth', 'token'], ['auth', 'token', '--sandbox'],
      ['auth', 'status'], ['login', '--complete', '0123456789abcdef'],
    ]) {
      await writeSignIn(null, profile);
      await follow(await say(args), args.join(' '));
    }
    await follow(await say(['login']), 'JSON for a browser');
    await follow(all(await terminal(['login', '--sandbox'], mine).exit), 'a terminal');

    const pasted = await login(['--no-browser'], mine);
    await follow(all(await complete(pasted, mine, 'cli_code_wrong')), 'a refused code');
    const file = fileOf(pasted.complete_command!);
    const past = { ...JSON.parse(await readFile(file, 'utf8')) as object, expires_at: '2026-01-01T00:00:00.000Z' };
    await writeFile(file, JSON.stringify(past));
    await follow(all(await complete(pasted, mine, 'cli_code_wrong')), 'an expired link');

    tyxter.person = 'wait';
    const stopped = await login([], mine);
    const { pid } = JSON.parse(await readFile(fileOf(stopped.complete_command!), 'utf8')) as { pid: number };
    process.kill(pid, 'SIGKILL');
    await follow(all(await complete(stopped, mine)), 'a stopped process');
    const failed = await login([], mine);
    const back = new URL(tyxter.decide(tyxter.waiting().requestId, 'deny'));
    back.searchParams.set('error', 'server_error');
    expect(await (await fetch(back)).text()).toBe('Go back to your terminal.');
    await follow(all(await complete(failed, mine)), 'a failed approval');
    tyxter.person = 'approve';

    await hold('sandbox', 'held1');
    await follow(await say(['checkpoint', '--api-url', tyxter.url.replace('127.0.0.1', 'localhost')]), 'another API');
    await hold('production', 'held2');
    await follow(await say(['checkpoint']), 'a production sign-in');
    await hold('sandbox', 'held3');
    await follow(await say(['listen', 'prod', ...hook]), 'a sandbox sign-in');
    await follow(await say(['simulate', 'inbound', '--from', 'a', '--to', 'b']), 'an ended simulation');
    events = [{ id: 'out_1', type: 'message.received', payload: {} }];
    await follow(await say(['listen', '--once', ...hook]), 'a failed forward');
    await follow(await say(['listen', '--once', '--json', ...hook]), 'a failed forward as JSON');
    events = [];
    tyxter.signIns.at(-1)!.revoked = true;
    await writeSignIn({ ...signIn('sandbox', 'held3'), access_token_expires_at: '2026-01-01T00:00:00.000Z' }, profile);
    await follow(await say(['checkpoint']), 'an ended sign-in');
    await writeSignIn({ ...signIn('sandbox', 'x'), access_token: 'tx_live_x' }, profile);
    await follow(await say(['checkpoint']), 'a token from elsewhere');

    // The new login writes the damaged file anew, so the other sign-ins in it are lost before it.
    directories.shift();
    untouched.splice(0, 2);
    await writeFile(join(config, 'credentials.json'), '{');
    await follow(await say(['checkpoint']), 'a damaged file');

    expect(ended.filter((token) => token.endsWith('_other'))).toEqual([]);
    expect([...new Set([...seen].map((command) =>
      command.split(' ').slice(0, 2).join(' ').replace(/ --(?!complete).*/, '')))].sort()).toEqual([
      'auth status', 'events resend', 'listen', 'listen prod', 'login', 'login --complete',
    ]);
    await expect(stat('pwned')).rejects.toThrow('ENOENT');
  }, 90_000);

  it('takes its flags before the variables', async () => {
    const chosen = join(home, 'chosen');
    const started = await login(['--no-browser', '--profile', 'work', '--config-dir', chosen], { TYXTER_PROFILE: 'other' });
    const code = new URL(tyxter.decide(tyxter.waiting().requestId)).searchParams.get('code')!;
    expect(await complete(started, { TYXTER_PROFILE: 'other' }, code)).toMatchObject({ code: 0 });
    vi.stubEnv('TYXTER_CONFIG_DIR', chosen);
    expect(await readSignIn('work')).toMatchObject({ access_token: tyxter.signIns[0]!.access });
    expect(await readSignIn('other')).toBeNull();
    const flags = ['--profile', 'work', '--config-dir', chosen];
    expect((await run(['auth', 'token', ...flags])).stdout).toBe(`${tyxter.signIns[0]!.access}\n`);
    expect((await run(['logout', ...flags])).code).toBe(0);
    expect(await readSignIn('work')).toBeNull();
  });
});
