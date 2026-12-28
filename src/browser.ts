import { spawn } from 'node:child_process';

type Environment = Record<string, string | undefined>;

function isWsl(env: Environment): boolean {
  return Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP);
}

/** Whether a browser on this computer can reach this process. */
export function hasLocalBrowser(
  env: Environment = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return false;
  if (platform === 'darwin' || platform === 'win32' || isWsl(env)) return true;
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

export function browserCommand(
  url: string,
  env: Environment = process.env,
  platform: NodeJS.Platform = process.platform,
): [string, string[]] {
  // Windows opens it through a program that takes the address as it is: `start`
  // belongs to cmd.exe, which reads `&` as the end of the command.
  if (platform === 'win32' || isWsl(env)) {
    return ['rundll32.exe', ['url.dll,FileProtocolHandler', url]];
  }
  return [platform === 'darwin' ? 'open' : 'xdg-open', [url]];
}

/** Resolves to whether an opener started. The link is always printed as well. */
export function openBrowser(url: URL): Promise<boolean> {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return Promise.resolve(false);
  const [command, args] = browserCommand(url.href);
  return new Promise((resolve) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('error', () => resolve(false));
    child.once('spawn', () => {
      child.unref();
      resolve(true);
    });
  });
}
