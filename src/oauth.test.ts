import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import { createLoginSecrets, exchangeCode, requestApproval, revokeToken } from './oauth.js';

let servers: Server[] = [];
afterEach(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  servers = [];
});

/** A server that gives every request the same answer. */
async function answering(status: number, body: string, headers: Record<string, string> = {}) {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? '');
    response.writeHead(status, headers).end(body);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server port');
  return { apiUrl: `http://127.0.0.1:${address.port}`, requests };
}

const code = { redirectUri: 'http://127.0.0.1:1/callback', verifier: 'v', code: 'c' };
const approval = (apiUrl: string) => requestApproval({
  apiUrl, redirectUri: code.redirectUri, environment: 'production', secrets: createLoginSecrets(),
});

describe('the sign-in endpoints', () => {
  it('sends a person to web pages only', async () => {
    for (const location of ['file:///etc/passwd', 'javascript:alert(1)', '/oauth/cli/consent']) {
      const { apiUrl } = await answering(302, '', { location });
      await expect(approval(apiUrl)).rejects.toThrow('not a web address');
    }
  });

  it('names every kind of refusal', async () => {
    for (const [body, message] of [
      ['{"error":"invalid_client","error_description":"Unknown\\nclient_id."}', 'Unknownclient_id. (invalid_client)'],
      ['{"error":{"code":"rate_limited","message":"Wait."}}', 'refused the sign-in: rate_limited'],
      ['<html>', 'refused the sign-in: HTTP 429'],
    ] as const) {
      const { apiUrl } = await answering(429, body);
      await expect(approval(apiUrl)).rejects.toThrow(message);
    }
  });

  it('does not take a code or a token to another address', async () => {
    const other = await answering(200, '{}');
    const { apiUrl } = await answering(307, '', { location: `${other.apiUrl}/oauth/token` });
    await expect(exchangeCode({ apiUrl, ...code })).rejects.toThrow('Could not reach');
    await expect(revokeToken(apiUrl, 'tyxter_rt_secret')).rejects.toThrow('Could not reach');
    expect(other.requests).toEqual([]);
  });

  it('does not quote tokens from an answer it cannot use', async () => {
    const { apiUrl } = await answering(200, '{"access_token":"tyxter_at_live_secret"}');
    const error = await exchangeCode({ apiUrl, ...code }).catch((reason: unknown) => String(reason));
    expect(error).toContain('without valid tokens');
    expect(error).not.toContain('tyxter_at_live_secret');
  });
});
