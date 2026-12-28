import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { signInFilePath } from 'tyxter/sign-in';

import { COMMAND_FLAGS, DEFAULT_API_URL, DEFAULT_APP_URL } from './args.js';
import type { EnvironmentKind } from './schemas.js';

/** What a command acts on. */
export interface CommandTarget {
  readonly environment: EnvironmentKind;
  /** The stored sign-in; absent when a key is used. */
  readonly profile?: string;
  readonly apiUrl: string;
  readonly appUrl?: string;
}

/** Stands for the reader's own webhook route. */
export const EXAMPLE_FORWARD_URL = 'http://localhost:3000/webhooks/tyxter';

interface Runtime
  extends Pick<NodeJS.Process, 'argv' | 'execArgv' | 'execPath' | 'platform'> {
  /** Where this module really is, with every link followed. */
  readonly module: string;
  readonly version: string;
}

const current: Runtime = {
  argv: process.argv,
  execArgv: process.execArgv,
  execPath: process.execPath,
  platform: process.platform,
  module: fileURLToPath(import.meta.url),
  version: (
    JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string;
    }
  ).version,
};

export const CLI_VERSION = current.version;

export function defaultProfile(environment: EnvironmentKind): string {
  return environment === 'sandbox' ? 'sandbox' : 'default';
}

/**
 * The one place that writes a command of this CLI, so that no command it prints
 * can act on another sign-in than the one it is about. Each value that is not
 * the default becomes a flag: the reader's shell may lack the variables of this one.
 */
export function printedCommand(
  name: string,
  target: CommandTarget,
  args: readonly string[] = [],
  runtime: Runtime = current,
): string {
  let start = ['npx', `@tyxter/cli${versionSuffix(runtime)}`];
  if (!slashes(runtime.module).includes('/node_modules/@tyxter/cli/')) {
    const [node, ...rest] = cliArgv(runtime);
    // PowerShell does not run a quoted path, and Windows installs Node in one with spaces.
    start = [runtime.platform === 'win32' ? 'node' : node!, ...rest];
  }
  return [...start, ...commandWords(name, target, args)]
    .map((word) => shellWord(word, runtime.platform))
    .join(' ');
}

/** The same command for a process that this one starts, after `cliArgv`. */
export function commandWords(
  name: string,
  target: CommandTarget,
  args: readonly string[] = [],
): string[] {
  // The file of a login holds the rest of its target.
  const accepted = args.includes('--complete') ? ['config-dir'] : COMMAND_FLAGS[name]!;
  const { environment, profile, apiUrl, appUrl } = target;
  const { TYXTER_PROFILE, TYXTER_API_URL, TYXTER_APP_URL, TYXTER_CONFIG_DIR, XDG_CONFIG_HOME } =
    process.env;
  const flag = (flagName: string, value: string | undefined): string[] => {
    if (value === undefined || !accepted.includes(flagName)) return [];
    // A value that starts with a dash would read as the next flag.
    return value.startsWith('-') ? [`--${flagName}=${value}`] : [`--${flagName}`, value];
  };
  /** Also names a default where this shell has a variable that says otherwise. */
  const unless = (usual: string, value: string | undefined, variable: string | undefined) =>
    value === usual && (!variable || variable === value) ? undefined : value;
  const directory =
    profile !== undefined && (TYXTER_CONFIG_DIR || XDG_CONFIG_HOME)
      ? resolve(dirname(signInFilePath()))
      : undefined;
  return [
    ...name.split(' '),
    ...args,
    ...(environment === 'sandbox' && accepted.includes('sandbox') ? ['--sandbox'] : []),
    ...flag('profile', unless(defaultProfile(environment), profile, TYXTER_PROFILE)),
    ...flag('config-dir', directory),
    ...flag('api-url', unless(DEFAULT_API_URL, apiUrl, TYXTER_API_URL)),
    ...flag('app-url', unless(DEFAULT_APP_URL, appUrl, TYXTER_APP_URL)),
  ];
}

/** What starts this same CLI again: the runtime, its flags and the script. */
export function cliArgv(runtime: Runtime = current): string[] {
  return [runtime.execPath, ...runtime.execArgv, runtime.argv[1] ?? ''];
}

/**
 * Empty for a reader on the released version. A prerelease is not what npx gets
 * by itself, and someone who typed a version meant that one.
 */
function versionSuffix({ version, module }: Runtime): string {
  if (version.includes('-')) return `@${version}`;
  const cache = /^(.*\/_npx\/[^/]+)\/node_modules\//.exec(slashes(module))?.[1];
  if (!cache) return '';
  try {
    // npx keeps the words it was started with here.
    const { _npx } = JSON.parse(readFileSync(`${cache}/package.json`, 'utf8')) as {
      _npx?: { packages?: unknown[] };
    };
    const typed = /^(?:@tyxter\/cli|tyxter-cli)@v?\d/;
    return _npx?.packages?.some((spec) => typed.test(String(spec))) ? `@${version}` : '';
  } catch {
    return '';
  }
}

function slashes(path: string): string {
  return path.replaceAll('\\', '/');
}

function shellWord(value: string, platform: NodeJS.Platform): string {
  // Between single quotes neither PowerShell nor a POSIX shell runs anything.
  if (platform === 'win32') {
    return /^[\w@+=:./\\-]+$/.test(value) ? value : `'${value.replaceAll("'", "''")}'`;
  }
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}
