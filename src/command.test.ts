import { describe, expect, it } from 'vitest';

import { cliCommand } from './command.js';

const started = (
  module: string,
  { platform = 'linux' as NodeJS.Platform, execArgv = [] as string[] } = {},
) => ({
  argv: ['node', module.replace('command', 'main')], execArgv,
  execPath: '/opt/node 24/bin/node', platform, module,
});

describe('the command that starts this CLI again', () => {
  it('is short for every install, whatever started it', () => {
    for (const module of [
      '/home/a/.npm/_npx/1f/node_modules/@tyxter/cli/dist/command.js',
      '/usr/local/lib/node_modules/@tyxter/cli/dist/command.js',
      '/home/a/.local/share/pnpm/global/5/.pnpm/@tyxter+cli@1/node_modules/@tyxter/cli/dist/command.js',
      'C:\\Users\\a b\\npm\\node_modules\\@tyxter\\cli\\dist\\command.js',
    ]) {
      expect(cliCommand(['login', '--complete', '0123456789abcdef'], started(module)))
        .toBe('npx @tyxter/cli login --complete 0123456789abcdef');
    }
  });

  it('is the path of a source checkout, for any shell of its system', () => {
    expect(cliCommand(['login'], started('/a b/tyxter-cli/src/command.ts', { execArgv: ['--import', 'tsx'] })))
      .toBe("'/opt/node 24/bin/node' --import tsx '/a b/tyxter-cli/src/main.ts' login");
    expect(cliCommand(['login'], started('C:\\a b\\tyxter-cli\\dist\\command.js', { platform: 'win32' })))
      .toBe('node "C:\\a b\\tyxter-cli\\dist\\main.js" login');
  });
});
