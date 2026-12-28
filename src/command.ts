import { fileURLToPath } from 'node:url';

interface Runtime
  extends Pick<NodeJS.Process, 'argv' | 'execArgv' | 'execPath' | 'platform'> {
  /** Where this module really is, with every link followed. */
  readonly module: string;
}

const current: Runtime = {
  argv: process.argv,
  execArgv: process.execArgv,
  execPath: process.execPath,
  platform: process.platform,
  module: fileURLToPath(import.meta.url),
};

/** What starts this same CLI again: the runtime, its flags and the script. */
export function cliArgv(runtime: Runtime = current): string[] {
  return [runtime.execPath, ...runtime.execArgv, runtime.argv[1] ?? ''];
}

/**
 * A command line the reader can run as it is. npx runs every install of this
 * package, also one that put no `tyxter` on the PATH; a source checkout is not one.
 */
export function cliCommand(args: readonly string[], runtime: Runtime = current): string {
  let start = ['npx', '@tyxter/cli'];
  if (!runtime.module.replaceAll('\\', '/').includes('/node_modules/@tyxter/cli/')) {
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
