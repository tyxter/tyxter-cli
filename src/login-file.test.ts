import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createLoginId,
  isLoginId,
  LOGIN_TTL_MS,
  prepareLoginDirectory,
  readLoginFile,
  writeLoginFile,
} from './login-file.js';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'tyxter-login-file-'));
  vi.stubEnv('TYXTER_CONFIG_DIR', directory);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

const failed = {
  status: 'failed', environment: 'sandbox', profile: 'sandbox', message: 'No.',
  api_url: 'https://api.tyxter.test', app_url: 'https://tyxter.test',
  expires_at: new Date().toISOString(),
} as const;

describe('the file of one login', () => {
  it('is removed by the next login once it has ended', async () => {
    const [ended, recent] = [createLoginId(), createLoginId()];
    await writeLoginFile(ended, failed);
    await writeLoginFile(recent, failed);
    await writeFile(join(directory, 'credentials.json'), '{}');
    const old = new Date(Date.now() - LOGIN_TTL_MS - 1_000);
    await utimes(join(directory, `login-${ended}.json`), old, old);
    await utimes(join(directory, 'credentials.json'), old, old);
    await prepareLoginDirectory();
    expect((await readdir(directory)).sort()).toEqual(['credentials.json', `login-${recent}.json`]);
    expect(await readLoginFile(ended)).toBeNull();
    expect(await readLoginFile(recent)).toEqual(failed);
  });

  it('is never quoted when it is broken', async () => {
    const id = createLoginId();
    expect(isLoginId(id)).toBe(true);
    await writeFile(join(directory, `login-${id}.json`), 'verifier-secret');
    const error = await readLoginFile(id).catch((reason: unknown) => String(reason));
    expect(error).toContain('Start the login again');
    expect(error).not.toContain('verifier-secret');
  });

  it('stops a login that could not be saved, before anyone approves it', async () => {
    await writeFile(join(directory, 'file'), '');
    vi.stubEnv('TYXTER_CONFIG_DIR', join(directory, 'file'));
    await expect(prepareLoginDirectory()).rejects.toThrow('Cannot save a sign-in in');
  });
});
