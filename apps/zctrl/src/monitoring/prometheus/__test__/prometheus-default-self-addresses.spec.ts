import { describe, expect, it, vi } from 'vitest';

import { PrometheusMonitoringError, createPrometheusMonitoringService } from '../prometheus.service';

const OWN_ADDRESS = '10.77.0.5';

vi.mock('../../../zctrl-network/self-network', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../zctrl-network/self-network')>();
  return {
    ...actual,
    discoverIpv4Interfaces: vi.fn(() => [
      {
        name: 'eth0',
        ip: '10.77.0.5',
        netmask: '255.255.255.0',
        prefix: 24,
        network: '10.77.0.0/24',
        isPrimary: true,
        interfaceType: 'other',
      },
    ]),
  };
});

describe('default self address source', () => {
  it('refuses an address that interface discovery returns and scrapes another private one', async () => {
    const get = vi.fn(async () => ({ status: 200, text: async () => 'up 1\n' }));
    const svc = createPrometheusMonitoringService('test', undefined, { get, post: vi.fn() }, undefined, undefined, {
      isAllowed: async () => true,
    });
    const scrape = { port: 9100, metricsPath: '/metrics' };
    const error = await svc.scrapeMetrics({ targetIp: OWN_ADDRESS, ...scrape }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PrometheusMonitoringError);
    expect(error).toHaveProperty('message', 'target_ip is not an allowed scrape target');
    expect(get).not.toHaveBeenCalled();
    await expect(svc.scrapeMetrics({ targetIp: '10.77.0.6', ...scrape })).resolves.toBe('up 1\n');
  });
});
