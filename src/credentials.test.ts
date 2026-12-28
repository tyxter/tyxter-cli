import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { writeSignIn } from 'tyxter/sign-in';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveAccess } from './credentials.js';

const API = 'https://api.tyxter.test';
const owner = {
  organization: { id: 'org_1', name: 'Loja Azul' }, project: { id: 'prj_1', name: 'Loja online' },
};
const signIn = (kind: 'production' | 'sandbox', fields: Record<string, unknown> = {}) => ({
  api_url: API, access_token: `tyxter_at_${kind === 'production' ? 'live' : 'sandbox'}_1`,
  access_token_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  refresh_token: 'tyxter_rt_1', ...owner, environment: { id: `env_${kind}`, kind }, ...fields,
});

let directory: string;
let request: ReturnType<typeof vi.fn<typeof fetch>>;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'tyxter-credentials-'));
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

describe('the credential of a command', () => {
  it('takes the API of the sign-in, and its token only where one belongs', async () => {
    await writeSignIn(signIn('sandbox'), 'sandbox');
    const access = await resolveAccess({}, 'sandbox');
    expect(access).toMatchObject({ apiUrl: API, environment: 'sandbox', profile: 'sandbox' });
    await access.fetchFn(`${API}/v1/account`, { headers: { authorization: `Bearer ${access.apiKey}` } });
    await access.fetchFn('http://localhost:3000/hook', { headers: { accept: '*/*' } });
    const sent = request.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization'));
    expect(sent).toEqual(['Bearer tyxter_at_sandbox_1', null]);
  });

  it('follows TYXTER_PROFILE for both environments and tells which one it holds', async () => {
    await writeSignIn(signIn('production'), 'shop');
    vi.stubEnv('TYXTER_PROFILE', 'shop');
    for (const needed of ['sandbox', 'production'] as const) {
      expect(await resolveAccess({}, needed)).toMatchObject({ environment: 'production' });
    }
  });

  it('reads the environment of an access token that is passed as a key', async () => {
    for (const [apiKey, environment] of [
      ['tyxter_at_live_1', 'production'], ['tyxter_at_sandbox_1', 'sandbox'],
      ['tx_live_1', 'production'], ['tx_sandbox_1', 'sandbox'],
    ]) {
      expect(await resolveAccess({ apiKey }, 'sandbox')).toMatchObject({ apiKey, environment });
    }
  });

  it('sends a request again only for a refused sign-in token', async () => {
    await writeSignIn(signIn('sandbox'), 'sandbox');
    const access = await resolveAccess({}, 'sandbox');
    request.mockImplementation(async () =>
      Response.json({ error: { code: 'organization_suspended' } }, { status: 401 }));
    const response = await access.fetchFn(`${API}/v1/account`, { headers: { authorization: '' } });
    expect([response.status, request.mock.calls.length]).toEqual([401, 1]);
    expect(await response.json()).toEqual({ error: { code: 'organization_suspended' } });
  });

  it('stops when the sign-in moves to another API while a command runs', async () => {
    await writeSignIn(signIn('sandbox'), 'sandbox');
    const access = await resolveAccess({}, 'sandbox');
    await writeSignIn(signIn('sandbox', { api_url: 'https://other.test' }), 'sandbox');
    const sent = access.fetchFn(`${API}/v1/account`, { headers: { authorization: '' } });
    await expect(sent).rejects.toThrow('was replaced');
    expect(request).not.toHaveBeenCalled();
  });

  it('refuses a token that is not from a sign-in', async () => {
    await writeSignIn(signIn('sandbox', { access_token: 'tx_live_key' }), 'sandbox');
    await expect(resolveAccess({}, 'sandbox')).rejects.toThrow('cannot use the sign-in');
  });
});
