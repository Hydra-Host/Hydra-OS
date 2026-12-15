import { isAppRoute } from '@ts-rest/core';
import { describe, expect, it } from 'vitest';
import { contract } from './index';
import { SIM_UFM_PREFIX, SIM_UFM_ROUTES, simUfmAuthorization, simUfmRouteKey, UfmSimViewSchema } from './schemas/ufm';

function bodyOf(name: 'addUfmFault' | 'setUfmCreateConflict') {
  const route = contract[name];
  if (!isAppRoute(route) || !('body' in route)) throw new Error(`${name} is not a mutation`);
  return route.body;
}

describe('ufm routes', () => {
  it('parses a sim UFM view with a partition, a fault and a request', () => {
    const view = UfmSimViewSchema.parse({
      available: true,
      enabled: true,
      url: 'https://127.0.0.1:9443',
      readError: null,
      state: {
        version: '6.25.1-7',
        createConflict: 'conflict',
        partitions: [{ pkey: '0x1000', members: [{ guid: '525400bc00010000', membership: 'full', index0: true }] }],
        faults: [{ id: 1, scope: 'writes', status: 503, latencyMs: null, remaining: 2 }],
        requests: [
          {
            at: '2026-11-02T00:00:00.000Z',
            method: 'POST',
            path: '/ufmRest/resources/pkeys',
            status: 503,
            durationMs: 3,
            faultId: 1,
          },
        ],
      },
    });
    expect(view.state?.partitions[0]?.members[0]?.index0).toBe(true);
  });

  it('defaults a fault to writes and refuses one with neither a status nor a latency', () => {
    const body = bodyOf('addUfmFault');
    expect(body.parse({ status: 503 })).toEqual({ scope: 'writes', status: 503 });
    expect(body.safeParse({ scope: 'reads' }).success).toBe(false);
    expect(body.safeParse({ status: 200 }).success).toBe(false);
    expect(body.safeParse({ latencyMs: 0 }).success).toBe(false);
  });

  it('accepts only the two create-conflict modes', () => {
    const body = bodyOf('setUfmCreateConflict');
    expect(body.safeParse({ mode: 'upsert' }).success).toBe(true);
    expect(body.safeParse({ mode: 'merge' }).success).toBe(false);
  });

  it('declares no write without a 409 for a stack that runs no sim UFM', () => {
    for (const name of ['addUfmFault', 'clearUfmFaults', 'setUfmCreateConflict'] as const) {
      expect(Object.keys(contract[name].responses)).toContain('409');
    }
  });
});

describe('the ufm-sim control routes', () => {
  it('declares every route once, under the /sim prefix', () => {
    const keys = Object.values(SIM_UFM_ROUTES).map(simUfmRouteKey);
    expect(new Set(keys).size).toBe(keys.length);
    expect(Object.values(SIM_UFM_ROUTES).every((route) => route.path.startsWith(`${SIM_UFM_PREFIX}/`))).toBe(true);
  });

  it('builds the Basic credential the sim server compares against', () => {
    expect(simUfmAuthorization('sim-ufm-admin', 'pw')).toBe(
      `Basic ${Buffer.from('sim-ufm-admin:pw').toString('base64')}`,
    );
  });
});
