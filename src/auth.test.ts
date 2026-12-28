import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { writeSignIn } from 'tyxter/sign-in';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { logout, printableToken, readAuthStatus } from './auth.js';

const API = 'https://api.tyxter.test';
const owner = {
  organization: { id: 'org_1', name: 'Loja Azul' }, project: { id: 'prj_1', name: 'Loja online' },
};
const signIn = (kind: 'production' | 'sandbox') => ({
  api_url: API, access_token: `tyxter_at_${kind === 'production' ? 'live' : 'sandbox'}_1`,
  access_token_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  refresh_token: 'tyxter_rt_1', ...owner, environment: { id: `env_${kind}`, kind },
});

let directory: string;
let request: ReturnType<typeof vi.fn<typeof fetch>>;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'tyxter-auth-'));
  vi.stubEnv('TYXTER_CONFIG_DIR', directory);
  vi.stubEnv('TYXTER_PROFILE', '');
  request = vi.fn<typeof fetch>(async () => Response.json({}));
  vi.stubGlobal('fetch', request);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

describe('auth status', () => {
  it('shows what it knows when the API cannot be asked', async () => {
    await writeSignIn(signIn('production'));
    request.mockRejectedValue(new TypeError('fetch failed'));
    expect(await readAuthStatus({})).toMatchObject({
      ok: false, in_use: 'sign_in',
      sign_ins: [{ status: 'unknown', message: 'fetch failed', ...owner, environment: 'production' }],
    });
    expect(await readAuthStatus({ apiUrl: 'http://127.0.0.1:4000' })).toMatchObject({
      in_use: null, sign_ins: [{ in_use: false }],
    });
  });

  it('tells a refused key without quoting the answer', async () => {
    request.mockImplementation(async () =>
      Response.json({ error: { code: 'invalid_api_key', message: 'tx_sandbox_x' } }, { status: 401 }));
    const status = await readAuthStatus({ apiKey: 'tx_sandbox_x', keySource: 'TYXTER_API_KEY' });
    expect(status).toMatchObject({
      ok: false, in_use: 'TYXTER_API_KEY',
      api_key: { status: 'refused', message: 'The API answered HTTP 401 (invalid_api_key).' },
    });
    expect(JSON.stringify(status)).not.toContain('tx_sandbox_x');
  });
});

describe('a profile that holds the other environment', () => {
  it('is neither printed nor signed out by mistake', async () => {
    await writeSignIn(signIn('production'), 'shop');
    vi.stubEnv('TYXTER_PROFILE', 'shop');
    expect(await printableToken({ environment: 'production' })).toBe('tyxter_at_live_1');
    await expect(printableToken({ environment: 'sandbox' })).rejects.toThrow('holds a production sign-in');
    await expect(logout({ environment: 'sandbox' })).rejects.toThrow('holds a production sign-in');
    expect(request).not.toHaveBeenCalled();
  });
});
