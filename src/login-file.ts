import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { signInFilePath } from 'tyxter/sign-in';

import { errorMessage } from './http.js';
import { type LoginFile, LoginFileSchema } from './schemas.js';

/** How long the server keeps a sign-in request. */
export const LOGIN_TTL_MS = 15 * 60_000;

/** Names the file in a command line, so it says nothing by itself. */
export function createLoginId(): string {
  return randomBytes(8).toString('hex');
}

export function isLoginId(value: string): boolean {
  return /^[0-9a-f]{16}$/.test(value);
}

function directory(): string {
  return dirname(signInFilePath());
}

function loginFilePath(id: string): string {
  return join(directory(), `login-${id}.json`);
}

/** Fails before anyone is asked to approve a sign-in this computer cannot keep. */
export async function prepareLoginDirectory(): Promise<void> {
  const path = directory();
  try {
    await mkdir(path, { recursive: true, mode: 0o700 });
    await access(path, constants.W_OK);
  } catch (error) {
    throw new Error(
      `Cannot save a sign-in in ${path}: ${errorMessage(error)}. Set TYXTER_CONFIG_DIR to a directory this user can write, or use TYXTER_API_KEY.`,
    );
  }
  await removeEndedLogins(path);
}

/** A login nobody completed leaves its file behind. */
async function removeEndedLogins(path: string): Promise<void> {
  for (const name of await readdir(path)) {
    if (!/^login-[0-9a-f]{16}\.json(\.tmp)?$/.test(name)) continue;
    const file = join(path, name);
    const written = await stat(file).catch(() => null);
    if (written && Date.now() - written.mtimeMs > LOGIN_TTL_MS) await rm(file, { force: true });
  }
}

export async function readLoginFile(id: string): Promise<LoginFile | null> {
  let text: string;
  try {
    text = await readFile(loginFilePath(id), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    return LoginFileSchema.parse(JSON.parse(text));
  } catch {
    // The parse error would quote the file, which can hold the verifier.
    throw new Error(`Cannot read ${loginFilePath(id)}. Start the login again.`);
  }
}

/** Only one process writes a login's file, so readers see a whole one or none. */
export async function writeLoginFile(id: string, content: LoginFile): Promise<void> {
  const file = loginFilePath(id);
  const draft = `${file}.tmp`;
  await rm(draft, { force: true });
  await writeFile(draft, `${JSON.stringify(content)}\n`, { mode: 0o600, flag: 'wx' });
  await rename(draft, file);
}

export async function removeLoginFile(id: string): Promise<void> {
  await rm(loginFilePath(id), { force: true });
}
