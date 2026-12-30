import { describe, expect, it } from 'vitest';

import { SessionReadCache } from '../../session/session-read-cache.js';
import type { RedfishRequestParams } from '../../transport/requester.js';

const SYSTEM = 'https://127.0.0.1/redfish/v1/Systems/1';

function request(method: string): RedfishRequestParams {
  return { url: SYSTEM, method, headers: {}, username: 'u', password: 'p', body: null, timeoutS: 5 };
}

function cacheAnswering(statuses: number[]) {
  const sent: string[] = [];
  const cache = new SessionReadCache((params) => {
    const status = statuses[sent.length] ?? 200;
    sent.push(params.method);
    return Promise.resolve({ status, text: `answer ${sent.length}`, headers: {} });
  });
  return { cache, sent };
}

describe('SessionReadCache', () => {
  it('serves a repeated successful GET from the first answer', async () => {
    const { cache, sent } = cacheAnswering([200]);

    const first = await cache.request(request('GET'));

    expect(await cache.request(request('get'))).toBe(first);
    expect(sent).toEqual(['GET']);
  });

  it.each([199, 300, 401, 404, 503])('asks the BMC again after a GET that answered %i', async (status) => {
    const { cache, sent } = cacheAnswering([status, 200]);

    expect((await cache.request(request('GET'))).status).toBe(status);
    expect((await cache.request(request('GET'))).status).toBe(200);
    expect(sent).toEqual(['GET', 'GET']);
  });

  it.each(['PATCH', 'POST', 'DELETE'])('drops the cached answers when a %s goes out', async (method) => {
    const { cache, sent } = cacheAnswering([]);

    await cache.request(request('GET'));
    await cache.request(request(method));
    await cache.request(request('GET'));

    expect(sent).toEqual(['GET', method, 'GET']);
  });

  it('sends every GET to the BMC after it is sealed', async () => {
    const { cache, sent } = cacheAnswering([]);

    await cache.request(request('GET'));
    cache.seal();
    await cache.request(request('GET'));
    await cache.request(request('GET'));

    expect(sent).toEqual(['GET', 'GET', 'GET']);
  });
});
