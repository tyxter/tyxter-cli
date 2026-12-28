import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { completeLogin, runBackgroundLogin } from './login.js';
import { createLoginId, prepareLoginDirectory, readLoginFile, writeLoginFile } from './login-file.js';

vi.mock('./login-file.js', async (load) => ({
  ...(await load<typeof import('./login-file.js')>()),
  LOGIN_TTL_MS: 200,
}));

let directory: string;
let requests: URL[];
const realFetch = fetch;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'tyxter-expiry-'));
  vi.stubEnv('TYXTER_CONFIG_DIR', directory);
  requests = [];
  vi.stubGlobal('fetch', async (url: URL) => {
    requests.push(url);
    return new Response(null, { status: 302, headers: { location: 'https://tyxter.test/consent' } });
  });
  await prepareLoginDirectory();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

const login = {
  environment: 'sandbox', apiUrl: 'https://api.tyxter.test', appUrl: 'https://tyxter.test',
  noBrowser: false, json: true,
} as const;

it('stops waiting for the browser when the request ends', async () => {
  const id = createLoginId();
  await runBackgroundLogin(login, id);
  expect(await readLoginFile(id)).toMatchObject({
    status: 'failed', message: expect.stringMatching(/link expired.*login --sandbox/),
  });
  const callback = requests[0]!.searchParams.get('redirect_uri')!;
  await expect(realFetch(callback)).rejects.toThrow('fetch failed');
});

it('does not send a code after the request ended', async () => {
  const id = createLoginId();
  await writeLoginFile(id, {
    status: 'waiting_for_code', environment: 'sandbox', profile: 'sandbox',
    expires_at: new Date(Date.now() - 1).toISOString(), api_url: login.apiUrl,
    redirect_uri: 'https://tyxter.test/oauth/cli/code', verifier: 'v',
  });
  await expect(completeLogin({ id, code: 'cli_code_1', json: true })).rejects.toThrow('link expired');
  expect(requests).toEqual([]);
  expect(await readdir(directory)).toEqual([]);
});
