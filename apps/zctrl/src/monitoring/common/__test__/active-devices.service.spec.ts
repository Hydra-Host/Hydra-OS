import { describe, expect, it, vi } from 'vitest';

import {
  collectZoneDeviceAddresses,
  extractAddress,
  extractBmcIp,
  getCachedDeviceTelemetry,
  iterActiveDeviceIds,
  type ActiveDevicesCache,
} from '../active-devices.service';

function makeCache(overrides: Partial<ActiveDevicesCache> = {}): ActiveDevicesCache {
  return {
    scan: vi.fn(async () => []),
    get: vi.fn(async () => null),
    ...overrides,
  };
}

async function collect<T>(gen: AsyncGenerator<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const v of gen) out.push(v);
  return out;
}

describe('iterActiveDeviceIds', () => {
  it('extracts device ids from device-metadata atom keys', async () => {
    const cache = makeCache({
      scan: vi.fn(async () => ['device:42:telemetry', 'device:1234:telemetry', 'device:abc-uuid-99:telemetry']),
    });
    const ids = await collect(iterActiveDeviceIds(cache));
    expect(ids.sort()).toEqual(['1234', '42', 'abc-uuid-99']);
  });

  it('ignores unrelated keys defensively', async () => {
    const cache = makeCache({
      scan: vi.fn(async () => [
        'device:42:telemetry',
        'totally:unrelated:key',
        'device:telemetry',
        'device:7:telemetry',
        'device:9:device_record',
      ]),
    });
    const ids = await collect(iterActiveDeviceIds(cache));
    expect(ids.sort()).toEqual(['42', '7']);
  });

  it('rejects when cache.scan throws, so a redis error is never read as an empty zone', async () => {
    const cache = makeCache({
      scan: vi.fn(async () => {
        throw new Error('redis down');
      }),
    });
    await expect(collect(iterActiveDeviceIds(cache))).rejects.toThrow('redis down');
  });

  it('supports composite device ids with embedded colons after segment slicing', async () => {
    const cache = makeCache({
      scan: vi.fn(async () => ['device:a:b:telemetry']),
    });
    const ids = await collect(iterActiveDeviceIds(cache));
    expect(ids).toEqual(['a:b']);
  });
});

describe('getCachedDeviceTelemetry', () => {
  it('returns parsed json on hit', async () => {
    const cache = makeCache({
      get: vi.fn(async () => JSON.stringify({ id: 42, interfaces: [] })),
    });
    const data = await getCachedDeviceTelemetry(cache, '42');
    expect(data).toEqual({ id: 42, interfaces: [] });
  });

  it('returns null on miss', async () => {
    const cache = makeCache({ get: vi.fn(async () => null) });
    expect(await getCachedDeviceTelemetry(cache, '42')).toBeNull();
  });

  it('returns null on malformed json', async () => {
    const cache = makeCache({ get: vi.fn(async () => 'not-json') });
    expect(await getCachedDeviceTelemetry(cache, '42')).toBeNull();
  });

  it('returns null when cache.get throws', async () => {
    const cache = makeCache({
      get: vi.fn(async () => {
        throw new Error('redis down');
      }),
    });
    expect(await getCachedDeviceTelemetry(cache, '42')).toBeNull();
  });
});

describe('extractBmcIp', () => {
  it('reads the bmc address the hub picked', () => {
    expect(extractBmcIp({ bmc_ip: '10.4.0.31' })).toBe('10.4.0.31');
  });

  it('returns null when the hub found no bmc address', () => {
    expect(extractBmcIp({ bmc_ip: null })).toBeNull();
    expect(extractBmcIp({})).toBeNull();
  });
});

describe('extractAddress', () => {
  const blob = { bmc_ip: '10.4.0.31', private_ip: '10.9.0.5', public_ip: '203.0.113.5' };

  it('reads each family from its own hub-picked key', () => {
    expect(extractAddress(blob, 'ipmi')).toBe('10.4.0.31');
    expect(extractAddress(blob, 'private')).toBe('10.9.0.5');
    expect(extractAddress(blob, 'public')).toBe('203.0.113.5');
  });

  it('treats an absent or empty public address as no public ping target', () => {
    expect(extractAddress({ ...blob, public_ip: null }, 'public')).toBeNull();
    expect(extractAddress({ ...blob, public_ip: '' }, 'public')).toBeNull();
  });

  it.each(['bmc.example.com', 'fe80::1%eth0', '[::1]', '10.0.0.1/24', '10.0.0.1\n', '999.1.1.1'])(
    'returns null for the address %j, which is not an IP literal',
    (address) => {
      expect(extractAddress({ ...blob, private_ip: address }, 'private')).toBeNull();
    },
  );

  it('accepts an IPv6 literal', () => {
    expect(extractAddress({ ...blob, private_ip: '2001:db8::5' }, 'private')).toBe('2001:db8::5');
  });

  it('returns null for an unknown family or absent blob', () => {
    expect(extractAddress(blob, 'bogus')).toBeNull();
    expect(extractAddress(null, 'private')).toBeNull();
  });
});

describe('collectZoneDeviceAddresses', () => {
  const atoms: Record<string, Record<string, unknown>> = {
    '1': { bmc_ip: '10.1.0.5', private_ip: '10.2.0.5', public_ip: '203.0.113.5' },
    '2': { bmc_ip: '10.1.0.6', private_ip: '', public_ip: null },
    '3': { hostname: 'switch-without-addresses' },
  };

  function atomCache(overrides: Partial<ActiveDevicesCache> = {}): ActiveDevicesCache {
    return makeCache({
      scan: vi.fn(async () => Object.keys(atoms).map((id) => `device:${id}:telemetry`)),
      get: vi.fn(async (key: string) => JSON.stringify(atoms[key.split(':')[1]])),
      ...overrides,
    });
  }

  it('gathers the ipmi, private and public address of every device atom and skips empty ones', async () => {
    const addresses = await collectZoneDeviceAddresses(atomCache());
    expect([...addresses].sort()).toEqual(['10.1.0.5', '10.1.0.6', '10.2.0.5', '203.0.113.5']);
  });

  it('reads device atoms side by side and keeps every address', async () => {
    let active = 0;
    let peak = 0;
    const ids = Array.from({ length: 40 }, (_, i) => String(i));
    const cache = makeCache({
      scan: vi.fn(async () => ids.map((id) => `device:${id}:telemetry`)),
      get: vi.fn(async (key: string) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 1));
        active -= 1;
        return JSON.stringify({ private_ip: `10.0.0.${key.split(':')[1]}` });
      }),
    });
    const addresses = await collectZoneDeviceAddresses(cache);
    expect(addresses.size).toBe(40);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(16);
  });

  it.each([
    '127.0.0.1',
    '0.0.0.0',
    '169.254.169.254',
    '100.64.0.1',
    '100.127.255.254',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fe80::1',
    '::ffff:127.0.0.1',
  ])('leaves out %s even when an atom publishes it', async (ip) => {
    const cache = atomCache({
      scan: vi.fn(async () => ['device:1:telemetry']),
      get: vi.fn(async () => JSON.stringify({ bmc_ip: ip, private_ip: '10.2.0.5' })),
    });
    expect([...(await collectZoneDeviceAddresses(cache))]).toEqual(['10.2.0.5']);
  });

  it.each(['10.1.0.5', '172.16.0.9', '192.168.1.1', '100.63.255.255', '100.128.0.1', '203.0.113.5', '2001:db8::5'])(
    'keeps the address %s',
    async (ip) => {
      const cache = atomCache({
        scan: vi.fn(async () => ['device:1:telemetry']),
        get: vi.fn(async () => JSON.stringify({ bmc_ip: ip })),
      });
      expect([...(await collectZoneDeviceAddresses(cache))]).toEqual([ip]);
    },
  );

  it('returns an empty set for a zone without device atoms', async () => {
    expect((await collectZoneDeviceAddresses(makeCache())).size).toBe(0);
  });

  it('rejects when the scan fails', async () => {
    const cache = atomCache({
      scan: vi.fn(async () => {
        throw new Error('redis down');
      }),
    });
    await expect(collectZoneDeviceAddresses(cache)).rejects.toThrow('redis down');
  });

  it('rejects when a device read fails instead of returning a partial set', async () => {
    const cache = atomCache({
      get: vi.fn(async () => {
        throw new Error('redis down');
      }),
    });
    await expect(collectZoneDeviceAddresses(cache)).rejects.toThrow('redis down');
  });
});
