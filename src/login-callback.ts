import { createServer, type ServerResponse } from 'node:http';

export type CallbackResult = { readonly code: string } | { readonly error: string };

export interface LoginCallback {
  readonly redirectUri: string;
  /**
   * The browser's one valid answer. Its page stays loading until `redirect` or
   * `fail`, so it never says more than this computer knows.
   */
  readonly answer: Promise<CallbackAnswer>;
  close(): Promise<void>;
}

export interface CallbackAnswer {
  readonly result: CallbackResult;
  redirect(url: string): Promise<void>;
  fail(): Promise<void>;
}

/** Listens on this computer only, on a free port, for the answer to one sign-in. */
export async function openLoginCallback(expected: {
  readonly state: string;
  readonly issuer: string;
}): Promise<LoginCallback> {
  let accept!: (answer: CallbackAnswer) => void;
  const answer = new Promise<CallbackAnswer>((resolve) => {
    accept = resolve;
  });
  let answered = false;
  const server = createServer((request, response) => {
    const target = `http://127.0.0.1${request.url ?? '/'}`;
    const url = URL.canParse(target) ? new URL(target) : null;
    if (request.method !== 'GET' || url?.pathname !== '/callback') {
      void reply(response, 404, 'Not found.');
      return;
    }
    const result = readResult(url.searchParams, expected);
    if (answered || !result) {
      void reply(response, 400, 'This is not the answer to the sign-in that waits here.');
      return;
    }
    answered = true;
    accept({
      result,
      redirect: (location) => reply(response, 302, '', { location }),
      fail: () => reply(response, 500, 'Go back to your terminal.'),
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port for the sign-in answer.');
  return {
    redirectUri: `http://127.0.0.1:${address.port}/callback`,
    answer,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function readResult(
  params: URLSearchParams,
  expected: { readonly state: string; readonly issuer: string },
): CallbackResult | null {
  // A repeated parameter reads as missing: which copy counts is not ours to guess.
  const read = (name: string) => {
    const values = params.getAll(name);
    return values.length === 1 && values[0] ? values[0] : undefined;
  };
  if (read('state') !== expected.state) return null;
  if (read('iss') !== expected.issuer) return null;
  const error = read('error');
  if (error) return { error };
  const code = read('code');
  return code ? { code } : null;
}

/** Resolves when the browser has the answer, or is gone. */
function reply(
  response: ServerResponse,
  status: number,
  text: string,
  headers: Record<string, string> = {},
): Promise<void> {
  return new Promise((resolve) => {
    response.once('close', resolve);
    if (response.destroyed) return resolve();
    response.writeHead(status, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'close',
      ...headers,
    });
    response.end(text);
  });
}
