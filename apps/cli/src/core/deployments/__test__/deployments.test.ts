import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCliClient } from '../../client.js';
import { getDeployment } from '../deployments.js';

describe('getDeployment applied layers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('tolerates a hub that predates the appliedLayers field', async () => {
    const body = {
      id: 'deployment-1',
      location: 'test-zone',
      isLocked: false,
      status: { value: 'provisioned', label: 'Provisioned' },
      powerStatus: { value: 'Running', label: 'Running' },
      customer: { deviceName: 'test-deployment', provisionedDate: '2026-07-28T00:00:00.000Z' },
      project: null,
      specs: {
        os: null,
        gpu: { model: '', count: 0 },
        cpu: { model: '', count: 0, totalCores: 0, totalThreads: 0 },
        memory: { total: 0 },
        storage: { nvmeCount: 0, nvmeSize: 0, ssdCount: 0, ssdSize: 0, hddCount: 0, hddSize: 0, total: 0 },
      },
      networking: { ipv4: null, ipv6: null, mac: null },
      sshKeys: [],
      lifecycleActions: [],
      lastProvision: null,
      defaultDiskLayouts: [],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })),
    );

    const result = await getDeployment(createCliClient('http://hub.test', { apiKey: 'key' }), 'deployment-1');

    expect(result.appliedLayers).toEqual([]);
  });
});
