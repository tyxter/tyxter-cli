import { basename } from 'node:path';

type Runtime = Pick<NodeJS.Process, 'argv' | 'execArgv' | 'execPath' | 'platform'>;

/** What starts this same CLI again: the runtime, its flags and the script. */
export function cliArgv(runtime: Runtime = process): string[] {
  return [runtime.execPath, ...runtime.execArgv, runtime.argv[1] ?? ''];
}

/**
 * A command line the reader can run as it is. Someone who came through npx has
 * no `tyxter` on their PATH, and neither has a source checkout.
 */
export function cliCommand(args: readonly string[], runtime: Runtime = process): string {
  const script = (runtime.argv[1] ?? '').replaceAll('\\', '/');
  let start: string[];
  if (/\/_npx\/|\/node_modules\/\.bin\//.test(script)) start = ['npx', '@tyxter/cli'];
  else if (basename(script) === 'tyxter') start = ['tyxter'];
  else {
    const [node, ...rest] = cliArgv(runtime);
    // PowerShell does not run a quoted path, and Windows installs Node in one with spaces.
    start = [runtime.platform === 'win32' ? 'node' : node!, ...rest];
  }
  return [...start, ...args].map((word) => shellWord(word, runtime.platform)).join(' ');
}

export function shellWord(value: string, platform: NodeJS.Platform = process.platform): string {
  if (/^[\w@%+=:,./-]+$/.test(value)) return value;
  return platform === 'win32' ? `"${value}"` : `'${value.replaceAll("'", `'\\''`)}'`;
}
