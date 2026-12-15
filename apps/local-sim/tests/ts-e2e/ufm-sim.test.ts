// Pure helpers the UFM partition steps assert with; no live stack.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CONTROL_CENTER_URL } from './control-center';
import { guidsStillListed, missingFullMembers, plainGuid, readSimUfm, type SimUfmPartitions } from './ufm-sim';

const STATE: SimUfmPartitions = {
  partitions: [
    {
      pkey: '0x1000',
      members: [
        { guid: '525400bc00010000', membership: 'full', index0: true },
        { guid: '525400bc00020000', membership: 'limited', index0: true },
        { guid: '525400bc00030000', membership: 'full', index0: false },
      ],
    },
    { pkey: '0x1001', members: [{ guid: '525400bc00040000', membership: 'full', index0: true }] },
  ],
};

describe('ufm-sim helpers', () => {
  it('normalizes the sysfs, 0x and plain GUID forms to one', () => {
    expect(plainGuid('5254:00BC:0001:0000')).toBe('525400bc00010000');
    expect(plainGuid('0x525400bc00010000')).toBe('525400bc00010000');
  });

  it('lists GUIDs that are absent, limited or not at index0 as missing full members', () => {
    expect(
      missingFullMembers(STATE, '0x01000', [
        '5254:00bc:0001:0000',
        '525400bc00020000',
        '525400bc00030000',
        'aaaa000000000001',
      ]),
    ).toEqual(['525400bc00020000', '525400bc00030000', 'aaaa000000000001']);
    expect(missingFullMembers(STATE, '0x2000', ['525400bc00010000'])).toEqual(['525400bc00010000']);
  });

  it('finds a GUID still listed in any partition', () => {
    expect(guidsStillListed(STATE, ['5254:00bc:0004:0000', 'ffff000000000001'])).toEqual(['0x1001:525400bc00040000']);
    expect(guidsStillListed({ partitions: [] }, ['525400bc00010000'])).toEqual([]);
  });
});

const SIM_STATE = { version: '6.25.1-7', createConflict: 'conflict', partitions: [], faults: [], requests: [] };

function answer(status: number, body: unknown) {
  const fetchMock = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(Response.json(body, { status })));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('readSimUfm', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the state the control center read from ufm-sim', async () => {
    const fetchMock = answer(200, {
      available: true,
      enabled: true,
      url: 'https://127.0.0.1:9443',
      state: SIM_STATE,
      readError: null,
    });
    await expect(readSimUfm()).resolves.toEqual(SIM_STATE);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`${CONTROL_CENTER_URL}/api/ufm`);
  });

  it('names the knob when the stack runs without the simulated UFM', async () => {
    answer(200, { available: true, enabled: false, url: null, state: null, readError: null });
    await expect(readSimUfm()).rejects.toThrow(/set ufmSim\.enable = true/);
  });

  it('passes the read error on when ufm-sim is unreachable', async () => {
    answer(200, {
      available: true,
      enabled: true,
      url: 'https://127.0.0.1:9443',
      state: null,
      readError: 'connect ECONNREFUSED 127.0.0.1:9443',
    });
    await expect(readSimUfm()).rejects.toThrow('ufm-sim is not readable: connect ECONNREFUSED 127.0.0.1:9443');
  });

  it('names the missing ufm plugin in a tree without it', async () => {
    answer(200, { available: false, enabled: false, url: null, state: null, readError: null });
    await expect(readSimUfm()).rejects.toThrow('needs the ufm plugin');
  });

  it('fails on a control center error status', async () => {
    answer(503, { error: 'down' });
    await expect(readSimUfm()).rejects.toThrow('control center /api/ufm answered 503');
  });
});
