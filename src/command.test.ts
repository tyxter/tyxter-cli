import { describe, expect, it } from 'vitest';

import { cliCommand } from './command.js';

const started = (script: string, platform: NodeJS.Platform = 'linux', execArgv: string[] = []) => ({
  argv: ['node', script], execArgv, execPath: '/opt/node 24/bin/node', platform,
});

describe('the command that starts this CLI again', () => {
  it('is the one the reader has', () => {
    const args = ['login', '--complete', '0123456789abcdef'];
    for (const [script, command] of [
      ['/home/a/.npm/_npx/1f/node_modules/.bin/tyxter', 'npx @tyxter/cli'],
      ['/home/a/app/node_modules/.bin/tyxter-cli', 'npx @tyxter/cli'],
      ['/usr/local/bin/tyxter', 'tyxter'],
      ['/repo/dist/main.js', "'/opt/node 24/bin/node' /repo/dist/main.js"],
    ] as const) {
      expect(cliCommand(args, started(script))).toBe(`${command} login --complete 0123456789abcdef`);
    }
    expect(cliCommand(['login'], started('/repo/src/main.ts', 'linux', ['--import', 'tsx'])))
      .toBe("'/opt/node 24/bin/node' --import tsx /repo/src/main.ts login");
  });

  it('runs in every Windows shell', () => {
    expect(cliCommand(['login'], started('C:\\npm-cache\\_npx\\1f\\node_modules\\@tyxter\\cli\\dist\\main.js', 'win32')))
      .toBe('npx @tyxter/cli login');
    expect(cliCommand(['login'], started('C:\\Users\\a b\\npm\\node_modules\\@tyxter\\cli\\dist\\main.js', 'win32')))
      .toBe('node "C:\\Users\\a b\\npm\\node_modules\\@tyxter\\cli\\dist\\main.js" login');
  });
});
