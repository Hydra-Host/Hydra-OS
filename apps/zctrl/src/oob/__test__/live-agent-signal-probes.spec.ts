// The read-only probes behind the live agent signals: a ping of the live address, the BMC power word, and the latest
// boot script fetch of the device. The ICMP and power services are fakes; credential opening is mocked.
import { describe, expect, it, vi } from 'vitest';

import { buildLiveAgentSignalProbes } from '../live-agent-signal-probes';

vi.mock('../power/power-control-context', () => ({
  credsFromPayload: (payload: { bmc_ip?: string }) => {
    if (payload.bmc_ip === undefined) throw new TypeError('Missing or invalid BMC credential payload');
    return { ip: payload.bmc_ip, username: 'u', password: 'p' };
  },
}));

function icmp(result: { result: string; metrics?: { icmpping?: number } }) {
  const executePingTest = vi.fn(async () => result);
  return { factory: { create: () => ({ executePingTest, executeBatchPingTest: vi.fn() }) }, executePingTest };
}

function power(state: string) {
  const powerStatus = vi.fn(async () => state);
  return { factory: { create: async () => ({ powerStatus }) }, powerStatus };
}

function store(markers: Record<string, string> = {}) {
  return {
    get: async (key: string) => markers[key] ?? null,
    hgetall: async () => ({}),
    scan: async (pattern: string) => Object.keys(markers).filter((key) => key.startsWith(pattern.slice(0, -1))),
  };
}

function chainMarker(deviceId: string, atMs: number): string {
  return JSON.stringify({ atMs, deviceId, flavor: 'full', kernelNetwork: 'static', kernelIp: '10.9.0.7', jobId: 'plan-1' });
}

describe('buildLiveAgentSignalProbes', () => {
  it('pings the live address once and reads an answer as reachable', async () => {
    const ping = icmp({ result: 'success', metrics: { icmpping: 1 } });
    const probes = buildLiveAgentSignalProbes(ping.factory as never, power('on').factory as never, store());

    await expect(probes.ping('plan-1', '10.9.0.7')).resolves.toBe(true);
    expect(ping.executePingTest).toHaveBeenCalledWith(expect.objectContaining({ ip: '10.9.0.7', count: 1 }));
  });

  it('reads a silent address as unreachable and a failed probe as unknown', async () => {
    const silent = buildLiveAgentSignalProbes(icmp({ result: 'success', metrics: { icmpping: 0 } }).factory as never, power('on').factory as never, store());
    const failed = buildLiveAgentSignalProbes(icmp({ result: 'failure' }).factory as never, power('on').factory as never, store());

    await expect(silent.ping('plan-1', '10.9.0.7')).resolves.toBe(false);
    await expect(failed.ping('plan-1', '10.9.0.7')).resolves.toBeNull();
  });

  it.each([
    ['on', 'on'],
    ['off', 'off'],
    ['unknown', 'unknown'],
    ['soft-off', 'unknown'],
  ])('maps the BMC power word %s to %s', async (word, expected) => {
    const bmc = power(word);
    const probes = buildLiveAgentSignalProbes(icmp({ result: 'success' }).factory as never, bmc.factory as never, store());

    await expect(probes.powerState('plan-1', { bmc_ip: '10.3.0.7' })).resolves.toBe(expected);
    expect(bmc.powerStatus).toHaveBeenCalledWith({ ip: '10.3.0.7', username: 'u', password: 'p' });
  });

  it('never reaches the BMC without credentials in the saga payload', async () => {
    const bmc = power('on');
    const probes = buildLiveAgentSignalProbes(icmp({ result: 'success' }).factory as never, bmc.factory as never, store());

    await expect(probes.powerState('plan-1', {})).rejects.toThrow('BMC credential');
    expect(bmc.powerStatus).not.toHaveBeenCalled();
  });

  it('finds the latest boot script fetch of this device only', async () => {
    const probes = buildLiveAgentSignalProbes(
      icmp({ result: 'success' }).factory as never,
      power('on').factory as never,
      store({
        'ipxe:chain:aa': chainMarker('dev-1', 1_000),
        'ipxe:chain:bb': chainMarker('dev-1', 3_000),
        'ipxe:chain:cc': chainMarker('dev-2', 9_000),
      }),
    );

    await expect(probes.latestBootAtMs('dev-1')).resolves.toBe(3_000);
    await expect(probes.latestBootAtMs('dev-3')).resolves.toBeNull();
  });
});
