import { BadRequestException, NotFoundException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HostPluginLiveOsSettings } from '../host-plugin-live-os-settings';

const prisma = { platformSettings: { upsert: vi.fn() }, layer: { findUnique: vi.fn() } };
const zoneLiveOs = { get: vi.fn(), set: vi.fn() };
const reader = {
  platformSlug: vi.fn(),
  platformDefault: vi.fn(),
  options: vi.fn().mockResolvedValue([{ slug: 'brokkr-live', name: 'Brokkr Live OS Bundle' }]),
};
const republisher = { enqueue: vi.fn() };
const logger = { log: vi.fn(), warn: vi.fn() };

describe('HostPluginLiveOsSettings', () => {
  let settings: HostPluginLiveOsSettings;

  beforeEach(() => {
    vi.clearAllMocks();
    settings = new HostPluginLiveOsSettings(
      prisma as never,
      reader as never,
      republisher as never,
      zoneLiveOs as never,
      logger as never,
    );
  });

  it('reports an unset platform default as null with the built-in effective live OS', async () => {
    reader.platformSlug.mockResolvedValue(null);
    reader.platformDefault.mockResolvedValue('brokkr-live');

    expect(await settings.getPlatformLiveOs()).toEqual({
      defaultLiveOs: null,
      effective: 'brokkr-live',
      options: [{ slug: 'brokkr-live', name: 'Brokkr Live OS Bundle' }],
    });
  });

  it('stores the platform default and republishes the zones without their own', async () => {
    prisma.layer.findUnique.mockResolvedValue({ id: 'layer-light' });
    reader.platformSlug.mockResolvedValue('brokkr-live-light');
    reader.platformDefault.mockResolvedValue('brokkr-live-light');

    await settings.setPlatformLiveOs({ liveOs: 'brokkr-live-light', triggeredByEmail: 'op@hydrahost.test' });

    expect(prisma.platformSettings.upsert).toHaveBeenCalledWith({
      where: { id: 'singleton' },
      create: { id: 'singleton', defaultLiveLayerId: 'layer-light' },
      update: { defaultLiveLayerId: 'layer-light' },
    });
    expect(republisher.enqueue).toHaveBeenCalledWith({ level: 'platform' });
  });

  it('queues a device-model republish for the model a plugin names', async () => {
    await settings.republishDeviceModel({ deviceModelId: '33333333-3333-4333-8333-333333333333' });

    expect(republisher.enqueue).toHaveBeenCalledWith({
      level: 'device-model',
      deviceModelId: '33333333-3333-4333-8333-333333333333',
    });
  });

  it('resolves and warns when the republish cannot be queued, since the model write already committed', async () => {
    republisher.enqueue.mockRejectedValueOnce(new Error('redis down'));

    await expect(
      settings.republishDeviceModel({ deviceModelId: '33333333-3333-4333-8333-333333333333' }),
    ).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('redis down'));
  });

  it('refuses a slug that is not a live OS', async () => {
    await expect(
      settings.setPlatformLiveOs({ liveOs: 'ubuntu-24.04', triggeredByEmail: 'op@hydrahost.test' }),
    ).rejects.toThrow(BadRequestException);

    expect(prisma.platformSettings.upsert).not.toHaveBeenCalled();
  });

  it('sets a zone live OS in any organization', async () => {
    zoneLiveOs.set.mockResolvedValue({ liveOs: 'brokkr-live-light', platformDefault: 'brokkr-live', options: [] });

    const result = await settings.setZoneLiveOs({
      zoneId: 'zone-1',
      liveOs: 'brokkr-live-light',
      triggeredByEmail: 'op@hydrahost.test',
    });

    expect(zoneLiveOs.set).toHaveBeenCalledWith('zone-1', 'brokkr-live-light');
    expect(result.liveOs).toBe('brokkr-live-light');
  });

  it('404s a missing zone', async () => {
    zoneLiveOs.get.mockResolvedValue(null);
    zoneLiveOs.set.mockResolvedValue(null);

    await expect(settings.getZoneLiveOs({ zoneId: 'gone' })).rejects.toThrow(NotFoundException);
    await expect(
      settings.setZoneLiveOs({ zoneId: 'gone', liveOs: null, triggeredByEmail: 'op@hydrahost.test' }),
    ).rejects.toThrow(NotFoundException);
  });
});
