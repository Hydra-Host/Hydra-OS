import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HubRedirectError, hubFetch, withHubRedirects } from '../hub-redirect.js';

const HUB = 'https://hub.example.com';
const HEADERS = {
  'x-api-key': 'brk_test',
  cookie: 'session=1',
  authorization: 'Bearer test',
  Origin: HUB,
  'Content-Type': 'application/json',
};

function redirect(status: number, location: string): Response {
  return new Response(null, { status, headers: { location } });
}

describe('hubFetch', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset().mockImplementation(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function call(index: number) {
    const [url, init] = fetchMock.mock.calls[index] ?? [];
    return { url, method: init?.method, body: init?.body, redirect: init?.redirect, headers: new Headers(init?.headers) };
  }

  it.each([
    ['another host', HUB, 'https://login.example.net/start', 'https://login.example.net'],
    ['another port', HUB, 'https://hub.example.com:8443/api', 'https://hub.example.com:8443'],
    ['plain http', HUB, 'http://hub.example.com/api', 'http://hub.example.com'],
    ['a protocol-relative address', HUB, '//login.example.net/start', 'https://login.example.net'],
    ['https on another port', 'http://hub.example.com:8080', 'https://hub.example.com:8443/api', 'https://hub.example.com:8443'],
  ])('does not request a redirect to %s', async (_name, base, location, target) => {
    fetchMock.mockResolvedValueOnce(redirect(302, location));

    const error = await hubFetch({ url: `${base}/api`, method: 'GET', headers: HEADERS }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HubRedirectError);
    expect(error).toMatchObject({
      message: `The hub at ${base}, or something in front of it, redirected to another address (${target}); the request was not sent there`,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([307, 308])('does not send the body of a POST to another address on a %i', async (status) => {
    fetchMock.mockResolvedValueOnce(redirect(status, 'https://login.example.net/start'));

    const sent = hubFetch({ url: `${HUB}/api`, method: 'POST', headers: HEADERS, body: '{"a":1}' });

    await expect(sent).rejects.toBeInstanceOf(HubRedirectError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(call(0).url).toBe(`${HUB}/api`);
  });

  it('names only the scheme, host and port of the other address', async () => {
    const target = new URL('https://login.example.net/start?token=abc#frag');
    target.username = 'user';
    target.password = 'word';
    fetchMock.mockResolvedValueOnce(redirect(302, target.href));

    const error = await hubFetch({ url: `${HUB}/api?key=1`, method: 'GET', headers: HEADERS }).catch((e: unknown) => e);

    expect(error).toMatchObject({
      message: `The hub at ${HUB}, or something in front of it, redirected to another address (https://login.example.net); the request was not sent there`,
    });
  });

  it.each([
    ['data:text/plain,abc', 'data:'],
    ['file:///srv/hub/start?token=abc#frag', 'file:'],
  ])('names only the scheme of %s, whose origin is opaque', async (location, scheme) => {
    fetchMock.mockResolvedValueOnce(redirect(302, location));

    const error = await hubFetch({ url: `${HUB}/api`, method: 'GET', headers: HEADERS }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HubRedirectError);
    expect(error).toMatchObject({
      message: `The hub at ${HUB}, or something in front of it, redirected to another address (${scheme}); the request was not sent there`,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses a hop that leaves the hub after one that stayed on it', async () => {
    fetchMock
      .mockResolvedValueOnce(redirect(308, 'https://hub.example.com/api'))
      .mockResolvedValueOnce(redirect(308, 'https://login.example.net/start'));

    const sent = hubFetch({ url: 'http://hub.example.com/api', method: 'POST', headers: HEADERS, body: '{}' });

    await expect(sent).rejects.toThrow('The hub at http://hub.example.com, or something in front of it');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['the same origin', HUB, '/api/v1/other'],
    ['https on the same host', 'http://hub.example.com', 'https://hub.example.com/api'],
  ])('keeps the credentials on a redirect to %s', async (_name, base, location) => {
    fetchMock.mockResolvedValueOnce(redirect(308, location));

    await hubFetch({ url: `${base}/api`, method: 'POST', headers: HEADERS, body: '{"a":1}' });

    expect(call(1)).toMatchObject({ method: 'POST', body: '{"a":1}' });
    expect(call(1).headers.get('x-api-key')).toBe('brk_test');
    expect(call(1).headers.get('cookie')).toBe('session=1');
    expect(call(1).headers.get('authorization')).toBe('Bearer test');
  });

  it.each([301, 302, 303])('turns a POST into a GET without a body on a %i', async (status) => {
    fetchMock.mockResolvedValueOnce(redirect(status, '/done'));

    await hubFetch({ url: `${HUB}/api`, method: 'POST', headers: HEADERS, body: '{}' });

    expect(call(1)).toMatchObject({ method: 'GET', body: undefined });
    expect(call(1).headers.has('content-type')).toBe(false);
  });

  it('gives up on a redirect loop', async () => {
    fetchMock.mockImplementation(async () => redirect(302, '/api'));

    const error = await hubFetch({ url: `${HUB}/api`, method: 'GET', headers: HEADERS }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HubRedirectError);
    expect(error).toMatchObject({ message: `Too many redirects from ${HUB}` });
    expect(fetchMock).toHaveBeenCalledTimes(21);
  });
});

describe('withHubRedirects', () => {
  interface Args {
    path: string;
    method: string;
    headers: Record<string, string>;
    body?: string;
    fetchOptions?: { redirect?: 'follow' | 'error' | 'manual'; cache?: 'no-store' };
  }

  function fetcher() {
    return vi
      .fn<(args: Args) => Promise<Response>>()
      .mockResolvedValueOnce(redirect(302, 'https://login.example.net/start'))
      .mockResolvedValue(new Response('{}', { status: 200 }));
  }

  it.each(['error', 'manual'] as const)('leaves a request that asks for redirect: %s alone', async (mode) => {
    const send = fetcher();
    const args: Args = { path: `${HUB}/api`, method: 'POST', headers: HEADERS, fetchOptions: { redirect: mode } };

    expect((await withHubRedirects(send)(args)).status).toBe(302);

    expect(send.mock.calls).toEqual([[args]]);
  });

  it.each([undefined, { cache: 'no-store' }, { redirect: 'follow' }] as const)(
    'does not request another address when the request options are %o',
    async (fetchOptions) => {
      const send = fetcher();

      const sent = withHubRedirects(send)({ path: `${HUB}/api`, method: 'POST', headers: HEADERS, fetchOptions });

      await expect(sent).rejects.toBeInstanceOf(HubRedirectError);
      expect(send.mock.calls.map(([args]) => [args.path, args.fetchOptions])).toEqual([
        [`${HUB}/api`, { ...fetchOptions, redirect: 'manual' }],
      ]);
    },
  );

  it('follows a redirect that stays on the hub with the same headers', async () => {
    const send = vi
      .fn<(args: Args) => Promise<Response>>()
      .mockResolvedValueOnce(redirect(307, '/api/v1/other'))
      .mockResolvedValue(new Response('{}', { status: 200 }));

    const answer = await withHubRedirects(send)({ path: `${HUB}/api`, method: 'POST', headers: HEADERS, body: '{}' });

    expect(answer.status).toBe(200);
    expect(send.mock.calls[1]?.[0]).toMatchObject({
      path: `${HUB}/api/v1/other`,
      method: 'POST',
      body: '{}',
      headers: HEADERS,
      fetchOptions: { redirect: 'manual' },
    });
  });
});
