import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type CommandTarget, printedCommand } from './command.js';

const production: CommandTarget = {
  environment: 'production', profile: 'default', apiUrl: 'https://api.tyxter.com',
  appUrl: 'https://tyxter.com',
};
const installed = '/usr/local/lib/node_modules/@tyxter/cli/dist/command.js';
const runtime = (module = installed, other: { platform?: NodeJS.Platform; execArgv?: string[]; version?: string } = {}) => ({
  argv: ['node', module.replace('command', 'main')], execArgv: [], execPath: '/opt/node 24/bin/node',
  platform: 'linux' as NodeJS.Platform, module, version: '1.2.3', ...other,
});

beforeEach(() => {
  for (const name of [
    'TYXTER_PROFILE', 'TYXTER_CONFIG_DIR', 'XDG_CONFIG_HOME', 'TYXTER_API_URL', 'TYXTER_APP_URL',
  ]) vi.stubEnv(name, undefined);
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('a printed command', () => {
  const print = (name: string, target: Partial<CommandTarget> = {}, args: string[] = []) =>
    printedCommand(name, { ...production, ...target }, args, runtime()).replace('npx @tyxter/cli ', '');

  it('names what is not the default, as far as the command takes it', () => {
    expect(print('login')).toBe('login');
    const custom = {
      environment: 'sandbox', profile: 'work', apiUrl: 'http://127.0.0.1:4000', appUrl: 'http://127.0.0.1:3000',
    } as const;
    vi.stubEnv('TYXTER_CONFIG_DIR', '/etc/tyxter');
    expect(print('login', custom, ['--no-browser'])).toBe(
      'login --no-browser --sandbox --profile work --config-dir /etc/tyxter --api-url http://127.0.0.1:4000 --app-url http://127.0.0.1:3000',
    );
    // The file of the login holds everything but its own place.
    expect(print('login', custom, ['--complete', '01'])).toBe('login --complete 01 --config-dir /etc/tyxter');
    expect(print('listen', custom)).toBe(
      'listen --profile work --config-dir /etc/tyxter --api-url http://127.0.0.1:4000',
    );
    expect(print('listen', { ...custom, profile: undefined })).toBe('listen --api-url http://127.0.0.1:4000');
  });

  it('names a default too where a variable of this shell says otherwise', () => {
    vi.stubEnv('TYXTER_PROFILE', 'work');
    vi.stubEnv('TYXTER_API_URL', 'http://127.0.0.1:4000');
    expect(print('auth status')).toBe('auth status --profile default --api-url https://api.tyxter.com');
    expect(print('auth status', { profile: 'work', apiUrl: 'http://127.0.0.1:4000' }))
      .toBe('auth status --profile work --api-url http://127.0.0.1:4000');
  });

  it('runs nothing that a value holds, in any shell', () => {
    const target = { ...production, profile: "it's $(id)" };
    expect(printedCommand('login', target, [], runtime()))
      .toBe("npx @tyxter/cli login --profile 'it'\\''s $(id)'");
    expect(printedCommand('login', target, [], runtime(installed, { platform: 'win32' })))
      .toBe("npx @tyxter/cli login --profile 'it''s $(id)'");
    expect(printedCommand('login', { ...production, profile: '-x' }, [], runtime()))
      .toBe('npx @tyxter/cli login --profile=-x');
  });
});

describe('the program of a printed command', () => {
  const start = (...args: Parameters<typeof runtime>) =>
    printedCommand('login', production, [], runtime(...args));

  it('is npx for every install, and the path of a source checkout', () => {
    for (const module of [
      installed,
      '/home/a/.local/share/pnpm/global/5/.pnpm/@tyxter+cli@1/node_modules/@tyxter/cli/dist/command.js',
      'C:\\Users\\a b\\npm\\node_modules\\@tyxter\\cli\\dist\\command.js',
    ]) expect(start(module)).toBe('npx @tyxter/cli login');
    expect(start('/a b/tyxter-cli/src/command.ts', { execArgv: ['--import', 'tsx'] }))
      .toBe("'/opt/node 24/bin/node' --import tsx '/a b/tyxter-cli/src/main.ts' login");
    expect(start('C:\\a b\\tyxter-cli\\dist\\command.js', { platform: 'win32' }))
      .toBe("node 'C:\\a b\\tyxter-cli\\dist\\main.js' login");
  });

  it('has a version for a prerelease, or when npx was given one', async () => {
    expect(start(installed, { version: '1.3.0-next.1' })).toBe('npx @tyxter/cli@1.3.0-next.1 login');
    const cache = await mkdtemp(join(tmpdir(), 'tyxter-npx-'));
    try {
      const root = join(cache, '_npx', '1f');
      await mkdir(root, { recursive: true });
      const module = join(root, 'node_modules/@tyxter/cli/dist/command.js');
      expect(start(module)).toBe('npx @tyxter/cli login');
      for (const [spec, program] of [
        ['@tyxter/cli', '@tyxter/cli'], ['@tyxter/cli@latest', '@tyxter/cli'],
        ['@tyxter/cli@1.2.3', '@tyxter/cli@1.2.3'], ['tyxter-cli@1.2.3', '@tyxter/cli@1.2.3'],
      ]) {
        await writeFile(join(root, 'package.json'), JSON.stringify({ _npx: { packages: [spec] } }));
        expect(start(module), spec).toBe(`npx ${program} login`);
      }
    } finally {
      await rm(cache, { recursive: true, force: true });
    }
  });
});

it('writes every command: no other module composes one', async () => {
  const composed: string[] = [];
  for (const file of await readdir('src')) {
    if (file === 'command.ts' || file.endsWith('.test.ts')) continue;
    const code = (await readFile(join('src', file), 'utf8'))
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
      // The usage lines show placeholders, not a command for someone's own sign-in.
      .replace(/export function helpText[\s\S]*?\n}\n/, '');
    for (const pattern of [
      /\btyxter (?:login|logout|auth|listen|checkpoint|logs|events|simulate|tour|doctor|status)\b.*/g,
      /.*(?:@tyxter\/cli|\btyxter \$\{|argv\[1\]).*/g,
      /.*(['"`])--(?:profile|config-dir|sandbox|api-url|app-url)\1.*/g,
    ]) composed.push(...[...code.matchAll(pattern)].map(([text]) => `${file}: ${text.trim()}`));
  }
  expect(composed).toEqual([]);
});
