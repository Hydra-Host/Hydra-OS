import { BadRequestException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';
import { HostPluginNetplanPublisher } from '../host-plugin-netplan-publisher';
import { NetplanPublisherService } from '../netplan-publisher.service';

const DEVICE_ID = '550e8400-e29b-41d4-a716-446655440000';

async function build(refreshForDevice: ReturnType<typeof vi.fn>) {
  const module = await Test.createTestingModule({
    providers: [HostPluginNetplanPublisher, { provide: NetplanPublisherService, useValue: { refreshForDevice } }],
  }).compile();
  return module.get(HostPluginNetplanPublisher);
}

describe('HostPluginNetplanPublisher', () => {
  it('delegates the refresh to the hub publisher and returns its write outcomes', async () => {
    const refreshForDevice = vi.fn().mockResolvedValue({ live: { written: true }, deploy: null });
    const publisher = await build(refreshForDevice);

    await expect(publisher.refreshForDevice({ deviceId: DEVICE_ID })).resolves.toEqual({
      live: { written: true },
      deploy: null,
    });
    expect(refreshForDevice).toHaveBeenCalledWith(DEVICE_ID);
  });

  it('keeps the stale reason and drops the suspended reason the plugin contract does not name', async () => {
    const publisher = await build(
      vi.fn().mockResolvedValue({
        live: { written: false, reason: 'stale' },
        deploy: { written: false, reason: 'suspended' },
      }),
    );

    await expect(publisher.refreshForDevice({ deviceId: DEVICE_ID })).resolves.toEqual({
      live: { written: false, reason: 'stale' },
      deploy: { written: false },
    });
  });

  it('passes host errors through so the plugin route keeps their status', async () => {
    const error = new BadRequestException('no zone');
    const publisher = await build(vi.fn().mockRejectedValue(error));

    await expect(publisher.refreshForDevice({ deviceId: DEVICE_ID })).rejects.toBe(error);
  });
});
