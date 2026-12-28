import { describe, expect, it } from 'vitest';

import { browserCommand, hasLocalBrowser, openBrowser } from './browser.js';

describe('the browser of this computer', () => {
  it('is out of reach over SSH and on Linux without a display', () => {
    const cases: [Record<string, string>, NodeJS.Platform, boolean][] = [
      [{ DISPLAY: ':0' }, 'linux', true],
      [{ WAYLAND_DISPLAY: 'wayland-0' }, 'linux', true],
      [{}, 'linux', false],
      [{ WSL_DISTRO_NAME: 'Debian' }, 'linux', true],
      [{ WSL_DISTRO_NAME: 'Debian', SSH_CONNECTION: '1' }, 'linux', false],
      [{}, 'darwin', true],
      [{ SSH_TTY: '/dev/ttys001' }, 'darwin', false],
      [{}, 'win32', true],
    ];
    for (const [env, platform, expected] of cases) {
      expect(hasLocalBrowser(env, platform), JSON.stringify([env, platform])).toBe(expected);
    }
  });

  it('gets the address as one argument of a program, never of a shell', () => {
    const url = 'https://tyxter.com/oauth/cli/consent?request_id=a&b=$(id)';
    expect(browserCommand(url, {}, 'darwin')).toEqual(['open', [url]]);
    expect(browserCommand(url, {}, 'linux')).toEqual(['xdg-open', [url]]);
    const windows = ['rundll32.exe', ['url.dll,FileProtocolHandler', url]];
    expect(browserCommand(url, {}, 'win32')).toEqual(windows);
    expect(browserCommand(url, { WSL_DISTRO_NAME: 'Debian' }, 'linux')).toEqual(windows);
  });

  it('is not opened for an address that is not a web page', async () => {
    expect(await openBrowser(new URL('file:///etc/passwd'))).toBe(false);
  });
});
