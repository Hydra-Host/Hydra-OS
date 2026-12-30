// Proves the NetBird client's requests, retry policy, plan-mode refusal and error mapping against a stubbed global fetch.
// Every case answers with real Response objects or a fetch rejection and reads back what fetch received.
import { HttpException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { NetbirdZoneAccessConfig } from '../../schemas';
import { NetbirdApiClient, UpstreamHttpException } from '../netbird-api.client';

const CONFIG: NetbirdZoneAccessConfig = {
  apiBaseUrl: 'https://api.netbird.io',
  apiToken: 'token',
  sharedGroupBridges: 'Brokkr Bridges',
  sharedGroupSupport: 'Support Agents',
  mode: 'apply',
  adminOrganizationId: '',
  routerMasquerade: true,
};

const fetchMock = vi.fn<typeof fetch>();

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function answerEvery(body: unknown, status = 200): void {
  fetchMock.mockImplementation(() => Promise.resolve(json(body, status)));
}

function rateLimited(retryAfter?: string): Response {
  return json(
    { message: 'rate limit exceeded', code: 429 },
    429,
    retryAfter === undefined ? {} : { 'retry-after': retryAfter },
  );
}

function fetchFailure(code: string, message = code): TypeError {
  return new TypeError('fetch failed', { cause: Object.assign(new Error(message), { code }) });
}

function timedOut(): DOMException {
  return new DOMException('The operation was aborted due to timeout', 'TimeoutError');
}

function sentBody(call = 0): unknown {
  const body = fetchMock.mock.calls[call]?.[1]?.body;
  return typeof body === 'string' ? JSON.parse(body) : body;
}

function sentLines(): Array<[string | undefined, string]> {
  return fetchMock.mock.calls.map(([input, init]) => [init?.method, String(input)]);
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fetchMock.mockReset();
});

describe('NetbirdApiClient request', () => {
  it('sends a read to the joined URL with the token, JSON content type and accept, and no body', async () => {
    answerEvery([]);

    await new NetbirdApiClient(CONFIG).listGroups();

    const [input, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(input)).toBe('https://api.netbird.io/api/groups');
    expect(init?.method).toBe('GET');
    expect(init?.body).toBeUndefined();
    expect(Object.fromEntries(new Headers(init?.headers))).toEqual({
      accept: 'application/json',
      authorization: 'Token token',
      'content-type': 'application/json',
    });
  });

  it('joins a self-hosted base URL that has a path and a trailing slash with a single slash', async () => {
    answerEvery([]);

    await new NetbirdApiClient({ ...CONFIG, apiBaseUrl: 'https://netbird.example.com/nb/' }).listPeers();

    expect(sentLines()).toEqual([['GET', 'https://netbird.example.com/nb/api/peers']]);
  });

  it('sends a write body as a JSON string', async () => {
    answerEvery({ id: 'grp-1', name: 'g' });

    await new NetbirdApiClient(CONFIG).createGroup('g');

    expect(sentLines()).toEqual([['POST', 'https://api.netbird.io/api/groups']]);
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe('{"name":"g"}');
  });

  it('gives every attempt a 15 second deadline', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    answerEvery([]);

    await new NetbirdApiClient(CONFIG).listGroups();

    expect(timeout).toHaveBeenCalledExactlyOnceWith(15_000);
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(timeout.mock.results[0]?.value);
  });

  it('accepts an answer with no body on a delete', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));

    await expect(new NetbirdApiClient(CONFIG).deleteGroup('grp-1')).resolves.toBeUndefined();
    expect(sentLines()).toEqual([['DELETE', 'https://api.netbird.io/api/groups/grp-1']]);
  });

  it('rejects an answer that is not JSON with a validation error and does not retry it', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>login</html>', { status: 200 }));

    const failure = new NetbirdApiClient(CONFIG).listGroups();

    await expect(failure).rejects.toBeInstanceOf(HttpException);
    await expect(failure).rejects.toMatchObject({
      status: 500,
      message: 'NetBird response failed Zod validation: [] Expected array, received string',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects an empty answer to a read with a validation error', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));

    await expect(new NetbirdApiClient(CONFIG).getGroup('g-1')).rejects.toMatchObject({
      message: 'NetBird response failed Zod validation: [] Expected object, received string',
    });
  });
});

describe('NetbirdApiClient.createSetupKey', () => {
  let client: NetbirdApiClient;

  beforeEach(() => {
    answerEvery({ id: 'sk-1', key: 'plaintext' });
    client = new NetbirdApiClient(CONFIG);
  });

  it('mints a single-use key that enrolls exactly one peer', async () => {
    await client.createSetupKey({ name: 'grant', expiresSeconds: 7200, autoGroups: ['grp-eph'] });

    expect(sentLines()).toEqual([['POST', 'https://api.netbird.io/api/setup-keys']]);
    expect(sentBody()).toMatchObject({
      type: 'one-off',
      usage_limit: 1,
      expires_in: 7200,
      auto_groups: ['grp-eph'],
    });
  });

  it('mints a reusable key when the caller asks for more than one use', async () => {
    await client.createSetupKey({ name: 'fleet', expiresSeconds: 3600, autoGroups: ['grp-zone'], usageLimit: 3 });

    expect(sentBody()).toMatchObject({ type: 'reusable', usage_limit: 3 });
  });

  it('omits ephemeral and allow_extra_dns_labels when the caller does not supply them', async () => {
    await client.createSetupKey({ name: 'grant', expiresSeconds: 7200, autoGroups: ['grp-eph'] });

    expect(sentBody()).not.toHaveProperty('ephemeral');
    expect(sentBody()).not.toHaveProperty('allow_extra_dns_labels');
  });

  it('forwards explicit ephemeral and allow_extra_dns_labels flags', async () => {
    await client.createSetupKey({
      name: 'bridge',
      expiresSeconds: 86400,
      autoGroups: ['grp-zone', 'grp-bridge', 'grp-shared-bridges'],
      ephemeral: false,
      allowExtraDnsLabels: true,
    });

    expect(sentBody()).toMatchObject({
      ephemeral: false,
      allow_extra_dns_labels: true,
      auto_groups: ['grp-zone', 'grp-bridge', 'grp-shared-bridges'],
    });
  });
});

describe('NetbirdApiClient.listGroups', () => {
  let client: NetbirdApiClient;

  beforeEach(() => {
    client = new NetbirdApiClient(CONFIG);
  });

  it('accepts groups whose peers are objects, as the management API returns them', async () => {
    answerEvery([
      {
        id: 'grp-bridges',
        name: 'Brokkr Bridges',
        peers_count: 2,
        issued: 'api',
        peers: [
          { id: 'peer-1', name: 'bridge-01', connected: true },
          { id: 'peer-2', name: 'bridge-02', connected: false },
        ],
      },
    ]);

    await expect(client.listGroups()).resolves.toEqual([
      expect.objectContaining({ id: 'grp-bridges', name: 'Brokkr Bridges' }),
    ]);
  });

  it('reads every peer with its hostname and overlay ip from one GET', async () => {
    answerEvery([
      { id: 'peer-1', name: 'bridge-01', hostname: 'bridge-01', ip: '100.64.0.5', connected: true },
      { id: 'peer-2', name: 'laptop' },
    ]);

    await expect(client.listPeers()).resolves.toEqual([
      { id: 'peer-1', hostname: 'bridge-01', ip: '100.64.0.5' },
      { id: 'peer-2' },
    ]);
    expect(sentLines()).toEqual([['GET', 'https://api.netbird.io/api/peers']]);
  });

  it('accepts null peers and resources on an empty self-hosted group', async () => {
    answerEvery([{ id: 'grp-empty', name: 'Empty', peers: null, resources: null }]);

    await expect(client.listGroups()).resolves.toEqual([expect.objectContaining({ id: 'grp-empty' })]);
  });

  it('accepts a router with null peer groups', async () => {
    answerEvery({ id: 'router-1', network_id: 'net-1', peer_groups: null });

    await expect(client.createRouter('net-1', 'grp-1')).resolves.toEqual(expect.objectContaining({ id: 'router-1' }));
  });

  it('repoints a router with a PUT that carries the full router body', async () => {
    answerEvery({ id: 'router-1', network_id: 'net-1', peer_groups: ['grp-2'] });

    await expect(client.updateRouter('net-1', 'router-1', 'grp-2')).resolves.toEqual(
      expect.objectContaining({ id: 'router-1', peer_groups: ['grp-2'] }),
    );
    expect(sentLines()).toEqual([['PUT', 'https://api.netbird.io/api/networks/net-1/routers/router-1']]);
    expect(sentBody()).toEqual({ peer_groups: ['grp-2'], metric: 9999, masquerade: true, enabled: true });
  });

  it.each([
    ['the default', CONFIG, true],
    ['routerMasquerade false', { ...CONFIG, routerMasquerade: false }, false],
  ])('sends the masquerade flag of %s in the POST and the PUT router bodies', async (_name, config, flag) => {
    answerEvery({ id: 'router-1', network_id: 'net-1', peer_groups: ['grp-2'] });
    const configured = new NetbirdApiClient(config);

    await configured.createRouter('net-1', 'grp-2');
    await configured.updateRouter('net-1', 'router-1', 'grp-2');

    const expected = { peer_groups: ['grp-2'], metric: 9999, masquerade: flag, enabled: true };
    expect(sentLines()).toEqual([
      ['POST', 'https://api.netbird.io/api/networks/net-1/routers'],
      ['PUT', 'https://api.netbird.io/api/networks/net-1/routers/router-1'],
    ]);
    expect(sentBody(0)).toEqual(expected);
    expect(sentBody(1)).toEqual(expected);
  });

  it('accepts a router answer with and without a masquerade flag', async () => {
    answerEvery([
      { id: 'router-1', peer_groups: ['grp-1'], masquerade: false },
      { id: 'router-2', peer_groups: ['grp-1'] },
    ]);

    await expect(client.listRouters('net-1')).resolves.toEqual([
      expect.objectContaining({ id: 'router-1', masquerade: false }),
      expect.objectContaining({ id: 'router-2' }),
    ]);
  });

  it('accepts policy rules whose endpoints are group objects', async () => {
    answerEvery([
      {
        id: 'pol-1',
        name: 'p',
        enabled: true,
        rules: [{ action: 'accept', sources: [{ id: 'g-1', name: 'G' }], destinations: null }],
      },
    ]);

    await expect(client.listPolicies()).resolves.toEqual([expect.objectContaining({ id: 'pol-1' })]);
  });

  it('sends existing resources back when renaming a group so the PUT does not drop them', async () => {
    answerEvery({ id: 'grp-1', name: 'New' });

    await client.updateGroup({ id: 'grp-1', resources: [{ id: 'res-1', type: 'subnet' }] }, 'New', ['peer-1']);

    expect(sentLines()).toEqual([['PUT', 'https://api.netbird.io/api/groups/grp-1']]);
    expect(sentBody()).toEqual({ name: 'New', peers: ['peer-1'], resources: [{ id: 'res-1', type: 'subnet' }] });
  });
});

describe('NetbirdApiClient.listNetworkResources', () => {
  let client: NetbirdApiClient;

  beforeEach(() => {
    client = new NetbirdApiClient(CONFIG);
  });

  it('accepts a resource whose groups are objects, as the management API returns them', async () => {
    answerEvery([
      {
        id: 'res-1',
        name: '(a1b2c3) Management',
        address: '10.0.0.0/24',
        groups: [{ id: 'g-1', name: 'G', peers_count: 1 }],
      },
    ]);

    await expect(client.listNetworkResources('net-1')).resolves.toEqual([
      expect.objectContaining({ id: 'res-1', address: '10.0.0.0/24', groups: [{ id: 'g-1' }] }),
    ]);
  });

  it('accepts a resource with null groups and no name', async () => {
    answerEvery([{ id: 'res-2', address: '10.0.1.0/24', groups: null }]);

    await expect(client.listNetworkResources('net-1')).resolves.toEqual([
      expect.objectContaining({ id: 'res-2', groups: null }),
    ]);
  });

  it('returns an empty list when NetBird answers null for a network with no resources', async () => {
    answerEvery(null);

    await expect(client.listNetworkResources('net-1')).resolves.toEqual([]);
  });
});

describe('NetbirdApiClient.listRouters', () => {
  it('returns an empty list when NetBird answers null for a network with no routers', async () => {
    answerEvery(null);

    await expect(new NetbirdApiClient(CONFIG).listRouters('net-1')).resolves.toEqual([]);
    expect(sentLines()).toEqual([['GET', 'https://api.netbird.io/api/networks/net-1/routers']]);
  });
});

describe('NetbirdApiClient.getGroup', () => {
  it('reads one group with its peers and resources', async () => {
    answerEvery({ id: 'g-1', name: 'G', peers: [{ id: 'p-1' }], resources: [{ id: 'r-1', type: 'subnet' }] });

    await expect(new NetbirdApiClient(CONFIG).getGroup('g-1')).resolves.toEqual({
      id: 'g-1',
      name: 'G',
      peers: [{ id: 'p-1' }],
      resources: [{ id: 'r-1', type: 'subnet' }],
    });
    expect(sentLines()).toEqual([['GET', 'https://api.netbird.io/api/groups/g-1']]);
  });
});

describe('NetbirdApiClient.getPolicy', () => {
  it('reads one policy with its rules, as the support policy read-back needs it', async () => {
    answerEvery({
      id: 'pol-1',
      name: 'p',
      enabled: true,
      rules: [{ sources: [{ id: 'grp-support', name: 'Support Agents' }], destinations: [{ id: 'g-zone' }] }],
    });

    await expect(new NetbirdApiClient(CONFIG).getPolicy('pol-1')).resolves.toEqual({
      id: 'pol-1',
      name: 'p',
      enabled: true,
      rules: [{ sources: [{ id: 'grp-support' }], destinations: [{ id: 'g-zone' }] }],
    });
    expect(sentLines()).toEqual([['GET', 'https://api.netbird.io/api/policies/pol-1']]);
  });
});

describe('NetbirdApiClient.updateNetworkResource', () => {
  it('sends the whole resource spec on the PUT', async () => {
    answerEvery({ id: 'r-1', address: '10.0.0.0/24' });

    await new NetbirdApiClient(CONFIG).updateNetworkResource('net-1', 'r-1', {
      name: 'a1b2c3-mgmt-10.0.0.0/24',
      description: 'bmc',
      address: '10.0.0.0/24',
      enabled: false,
      groups: ['g-1'],
    });

    expect(sentLines()).toEqual([['PUT', 'https://api.netbird.io/api/networks/net-1/resources/r-1']]);
    expect(sentBody()).toEqual({
      name: 'a1b2c3-mgmt-10.0.0.0/24',
      description: 'bmc',
      address: '10.0.0.0/24',
      enabled: false,
      groups: ['g-1'],
    });
  });
});

describe('NetbirdApiClient retry policy', () => {
  let client: NetbirdApiClient;

  beforeEach(() => {
    vi.useFakeTimers();
    client = new NetbirdApiClient(CONFIG);
  });

  it('does not retry POST creates on response timeout', async () => {
    fetchMock.mockRejectedValue(timedOut());

    await expect(client.createGroup('Brokkr Zone (a1b2c3) - zone-a')).rejects.toMatchObject({
      status: 500,
      message: 'NetBird request failed: no-response timeout of 15000ms exceeded',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry POST creates on 5xx', async () => {
    answerEvery({}, 503);

    await expect(client.createSetupKey({ name: 'k', expiresSeconds: 60, autoGroups: [] })).rejects.toBeDefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each<'PUT' | 'PATCH'>(['PUT', 'PATCH'])('does not retry a %s on a dropped connection', async (method) => {
    fetchMock.mockRejectedValue(fetchFailure('ECONNRESET', 'read ECONNRESET'));

    await expect(
      client.request({ method, url: '/api/groups/grp-1', data: {}, schema: z.unknown() }),
    ).rejects.toBeDefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(['ETIMEDOUT', 'ECONNRESET', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'])(
    'retries GET reads on a transient %s',
    async (code) => {
      fetchMock.mockRejectedValueOnce(fetchFailure(code)).mockResolvedValueOnce(json([]));

      const promise = client.listGroups();
      await vi.runAllTimersAsync();
      await expect(promise).resolves.toEqual([]);

      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it('retries GET reads that timed out', async () => {
    fetchMock.mockRejectedValueOnce(timedOut()).mockResolvedValueOnce(json([]));

    const promise = client.listGroups();
    await vi.runAllTimersAsync();
    await expect(promise).resolves.toEqual([]);

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retries DELETE on transient errors', async () => {
    fetchMock.mockResolvedValueOnce(json({}, 502)).mockResolvedValueOnce(json({}));

    const promise = client.deleteGroup('grp-1');
    await vi.runAllTimersAsync();
    await expect(promise).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('backs off half a second, then doubles, and gives up on a failing read after five attempts', async () => {
    answerEvery({}, 500);

    const failure = expect(client.listGroups()).rejects.toMatchObject({
      status: 500,
      message: 'NetBird request failed: 500 Request failed with status code 500',
    });
    await vi.advanceTimersByTimeAsync(499);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(4_000);

    await failure;
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('does not retry a refused connection', async () => {
    fetchMock.mockRejectedValue(fetchFailure('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:443'));

    await expect(client.listGroups()).rejects.toMatchObject({
      status: 500,
      message: 'NetBird request failed: no-response connect ECONNREFUSED 127.0.0.1:443',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry a read on a 4xx', async () => {
    answerEvery({}, 403);

    await expect(client.listGroups()).rejects.toBeDefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries a rate-limited POST with no Retry-After after two, then four seconds', async () => {
    fetchMock
      .mockResolvedValueOnce(rateLimited())
      .mockResolvedValueOnce(rateLimited())
      .mockResolvedValueOnce(json({ id: 'grp-1', name: 'g' }));

    const promise = client.createGroup('g');
    await vi.advanceTimersByTimeAsync(1_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);

    await expect(promise).resolves.toEqual({ id: 'grp-1', name: 'g' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('caps the rate-limit backoff at ten seconds and gives up after five attempts', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(rateLimited()));

    const failure = expect(client.deleteGroup('grp-1')).rejects.toMatchObject({ upstreamStatus: 429 });
    await vi.advanceTimersByTimeAsync(23_999);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);

    await failure;
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('waits the seconds a Retry-After header names', async () => {
    fetchMock.mockResolvedValueOnce(rateLimited('7')).mockResolvedValueOnce(json([]));

    const promise = client.listGroups();
    await vi.advanceTimersByTimeAsync(6_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    await expect(promise).resolves.toEqual([]);
  });

  it('waits the seconds of the first Retry-After header when NetBird sends two', async () => {
    const twice = new Response('{}', {
      status: 429,
      headers: [
        ['retry-after', '5'],
        ['retry-after', '9'],
      ],
    });
    fetchMock.mockResolvedValueOnce(twice).mockResolvedValueOnce(json([]));

    const promise = client.listGroups();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    await expect(promise).resolves.toEqual([]);
  });

  it('waits until the date a Retry-After header names', async () => {
    vi.setSystemTime(new Date('2026-11-13T00:00:00Z'));
    fetchMock.mockResolvedValueOnce(rateLimited('Fri, 13 Nov 2026 00:00:03 GMT')).mockResolvedValueOnce(json([]));

    const promise = client.listPeers();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    await expect(promise).resolves.toEqual([]);
  });

  it('falls back to the two second backoff when Retry-After is not a number or a date', async () => {
    fetchMock.mockResolvedValueOnce(rateLimited('soon')).mockResolvedValueOnce(json([]));

    const promise = client.listGroups();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    await expect(promise).resolves.toEqual([]);
  });

  it('surfaces a 429 whose Retry-After is over a minute without waiting', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(rateLimited('3600')));

    await expect(client.createPolicy({ name: 'p', enabled: true, rules: [] })).rejects.toMatchObject({
      upstreamStatus: 429,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('NetbirdApiClient in plan mode', () => {
  let client: NetbirdApiClient;

  beforeEach(() => {
    answerEvery([]);
    client = new NetbirdApiClient({ ...CONFIG, mode: 'plan' });
  });

  it('still reads', async () => {
    await expect(client.listGroups()).resolves.toEqual([]);

    expect(sentLines()).toEqual([['GET', 'https://api.netbird.io/api/groups']]);
  });

  it.each([
    ['POST', (c: NetbirdApiClient) => c.createGroup('Brokkr Zone (a1b2c3) - zone-a')],
    ['POST', (c: NetbirdApiClient) => c.createSetupKey({ name: 'k', expiresSeconds: 86_400, autoGroups: ['g'] })],
    ['PUT', (c: NetbirdApiClient) => c.updateGroup({ id: 'grp-1', resources: [] }, 'g', ['peer-1'])],
    ['PUT', (c: NetbirdApiClient) => c.updateRouter('net-1', 'router-1', 'grp-1')],
    ['DELETE', (c: NetbirdApiClient) => c.deleteGroup('grp-1')],
    ['DELETE', (c: NetbirdApiClient) => c.deleteSetupKey('sk-1')],
  ])('refuses a %s before it leaves the process', async (verb, write) => {
    const refused = write(client);

    await expect(refused).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(refused).rejects.toThrow(`NetBird ${verb} /api/`);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('NetbirdApiClient missing-resource mapping', () => {
  let client: NetbirdApiClient;

  beforeEach(() => {
    client = new NetbirdApiClient(CONFIG);
  });

  it('maps a 404 delete to NotFoundException so teardown stays idempotent', async () => {
    answerEvery({ message: 'not found' }, 404);

    await expect(client.deleteNetwork('net-1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('maps a 404 with a body that is not JSON to NotFoundException', async () => {
    fetchMock.mockResolvedValueOnce(new Response('404 page not found', { status: 404 }));

    const failure = client.deleteNetwork('net-1');

    await expect(failure).rejects.toBeInstanceOf(NotFoundException);
    await expect(failure).rejects.toMatchObject({ message: 'NetBird resource not found' });
  });

  it('maps the 400 live NetBird answers for a missing group to NotFoundException', async () => {
    answerEvery({ message: 'group: grp-1 not found', code: 400 }, 400);

    await expect(client.deleteGroup('grp-1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('maps a body with code 404 to NotFoundException regardless of status', async () => {
    answerEvery({ code: 404 }, 400);

    await expect(client.deletePolicy('pol-1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('does not treat an unrelated 400 as not-found', async () => {
    answerEvery({ message: 'invalid request', code: 400 }, 400);

    await expect(client.deleteGroup('grp-1')).rejects.not.toBeInstanceOf(NotFoundException);
  });

  it('surfaces the NetBird message and status of a 422 as an UpstreamHttpException', async () => {
    answerEvery({ message: 'resource name already exists', code: 422 }, 422);

    const failure = client.createNetworkResource('net-1', 'dup', '10.0.0.0/24', []);

    await expect(failure).rejects.toBeInstanceOf(UpstreamHttpException);
    await expect(failure).rejects.toMatchObject({
      status: 500,
      upstreamStatus: 422,
      message: 'NetBird request failed (422): resource name already exists',
    });
  });

  it('keeps the generic error when the body carries no message', async () => {
    answerEvery({}, 502);

    const failure = client.createGroup('x');

    await expect(failure).rejects.not.toBeInstanceOf(UpstreamHttpException);
    await expect(failure).rejects.toMatchObject({
      status: 500,
      message: 'NetBird request failed: 502 Request failed with status code 502',
    });
  });

  it('keeps the generic error, without the body, when the answer is not JSON', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>bad gateway</html>', { status: 502 }));

    await expect(client.createGroup('x')).rejects.toMatchObject({
      message: 'NetBird request failed: 502 Request failed with status code 502',
    });
  });

  it('reports a body that breaks off with the status it came with', async () => {
    const broken = new ReadableStream({
      start(controller) {
        controller.error(new TypeError('terminated'));
      },
    });
    fetchMock.mockResolvedValueOnce(new Response(broken, { status: 200 }));

    await expect(client.createGroup('x')).rejects.toMatchObject({
      message: 'NetBird request failed: 200 stream has been aborted',
    });
  });

  it('reports a peer that closed the socket as a hang up', async () => {
    fetchMock.mockRejectedValue(fetchFailure('UND_ERR_SOCKET', 'other side closed'));

    await expect(client.createGroup('x')).rejects.toMatchObject({
      message: 'NetBird request failed: no-response socket hang up',
    });
  });

  it('maps a request that fetch refuses to send to the unknown error, without the URL', async () => {
    fetchMock.mockRejectedValue(
      new TypeError('Request cannot be constructed from a URL that includes credentials: https://u:p@netbird.test/api'),
    );

    await expect(client.createGroup('x')).rejects.toMatchObject({
      status: 500,
      message: 'NetBird request failed: unknown error',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['ftp://netbird.example.com', 'ftp:'],
    ['netbird.example.com:33073', 'netbird.example.com:'],
  ])('refuses the base URL %s without a request or a retry', async (apiBaseUrl, protocol) => {
    await expect(new NetbirdApiClient({ ...CONFIG, apiBaseUrl }).listGroups()).rejects.toMatchObject({
      status: 500,
      message: `NetBird request failed: no-response Unsupported protocol ${protocol}`,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
