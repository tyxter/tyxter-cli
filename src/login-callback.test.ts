import { describe, expect, it } from 'vitest';

import { openLoginCallback } from './login-callback.js';

describe('the answer to a sign-in', () => {
  it('is taken once, and its page waits for the outcome', async () => {
    const callback = await openLoginCallback({ state: 's', issuer: 'https://api.test' });
    try {
      expect(callback.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      const valid = `${callback.redirectUri}?code=c&state=s&iss=https%3A%2F%2Fapi.test`;
      expect((await fetch(`${valid}&state=other`)).status).toBe(400);
      const first = fetch(valid, { redirect: 'manual' });
      const answer = await callback.answer;
      expect(answer.result).toEqual({ code: 'c' });
      expect((await fetch(valid)).status).toBe(400);
      await answer.redirect('https://tyxter.test/done');
      expect((await first).headers.get('location')).toBe('https://tyxter.test/done');
    } finally {
      await callback.close();
    }
  });

  it('reaches only this computer, at one address', async () => {
    const callback = await openLoginCallback({ state: 's', issuer: 'i' });
    try {
      const { port } = new URL(callback.redirectUri);
      expect((await fetch(callback.redirectUri)).status).toBe(400);
      // Both are this computer too, and a server open to the network answers there.
      for (const host of ['127.0.0.2', '[::1]']) {
        await expect(fetch(`http://${host}:${port}/callback`)).rejects.toThrow('fetch failed');
      }
    } finally {
      await callback.close();
    }
  });

  it('does not hold the command when the browser went away', async () => {
    const callback = await openLoginCallback({ state: 's', issuer: 'i' });
    const leaving = new AbortController();
    const page = fetch(`${callback.redirectUri}?error=access_denied&state=s&iss=i`, {
      signal: leaving.signal,
    }).catch(() => null);
    const answer = await callback.answer;
    expect(answer.result).toEqual({ error: 'access_denied' });
    leaving.abort();
    await page;
    await answer.fail();
    await callback.close();
  });
});
