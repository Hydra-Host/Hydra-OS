// Proves discovery fills an empty device model from SMBIOS and leaves an operator's choice alone; tx is mocked.
import type { LoggerService } from 'src/logger/logger.service';
import type { PrismaClient } from 'src/prisma/prisma.client';
import { describe, expect, it, vi } from 'vitest';
import { applyMutations } from '../apply-mutations';

const silentLogger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as LoggerService;

const DEVICE_ID = 'device-uuid-1';
const deviceModel = { manufacturer: ' SUPERMICRO ', model: ' SYS-222GS-NB3OT-ALC ' };

interface Catalog {
  manufacturer?: { id: string; name: string };
  model?: { id: string };
}

function makeHarness(storedModelId: string | null, catalog: Catalog = {}) {
  const tx = {
    device: { findUnique: vi.fn().mockResolvedValue({ deviceModelId: storedModelId }), update: vi.fn() },
    $queryRaw: vi
      .fn()
      .mockResolvedValueOnce(catalog.manufacturer ? [catalog.manufacturer] : [])
      .mockResolvedValueOnce(catalog.model ? [catalog.model] : []),
    manufacturer: {
      createManyAndReturn: vi.fn().mockResolvedValue([{ id: 'new-manufacturer', name: 'SUPERMICRO' }]),
    },
    deviceModel: { createManyAndReturn: vi.fn().mockResolvedValue([{ id: 'new-model' }]) },
  };
  const prisma = {
    $transaction: vi.fn(async (cb: (t: typeof tx) => Promise<unknown>) => cb(tx)),
  } as unknown as PrismaClient;
  return { prisma, tx };
}

describe('applyMutations: device model', () => {
  it('links a catalog model without adding rows when the manufacturer and model are known', async () => {
    const { prisma, tx } = makeHarness(null, {
      manufacturer: { id: 'supermicro-id', name: 'Supermicro' },
      model: { id: 'catalog-model' },
    });

    const result = await applyMutations(prisma, DEVICE_ID, { deviceModel }, silentLogger);

    expect(result.issues).toEqual([]);

    expect(tx.manufacturer.createManyAndReturn).not.toHaveBeenCalled();
    expect(tx.deviceModel.createManyAndReturn).not.toHaveBeenCalled();
    expect(tx.device.update).toHaveBeenCalledWith({
      where: { id: DEVICE_ID },
      data: { deviceModelId: 'catalog-model' },
    });
  });

  it('looks the manufacturer up by slug, then by the trimmed lower-case name', async () => {
    const { prisma, tx } = makeHarness(null, { manufacturer: { id: 'supermicro-id', name: 'Super Micro' } });

    await applyMutations(prisma, DEVICE_ID, { deviceModel }, silentLogger);

    expect(tx.$queryRaw.mock.calls[0]?.slice(1)).toEqual(['supermicro', 'supermicro', 'supermicro']);
  });

  it('looks the model up by the catalog-name slug, then by the trimmed lower-case model', async () => {
    const { prisma, tx } = makeHarness(null, { manufacturer: { id: 'supermicro-id', name: 'Super Micro' } });

    await applyMutations(prisma, DEVICE_ID, { deviceModel }, silentLogger);

    expect(tx.$queryRaw.mock.calls[1]?.slice(1)).toEqual([
      'super-micro-sys-222gs-nb3ot-alc',
      'supermicro-id',
      'sys-222gs-nb3ot-alc',
      'super-micro-sys-222gs-nb3ot-alc',
    ]);
  });

  it('adds a manufacturer and model the catalog lacks, trimmed and with their slugs', async () => {
    const { prisma, tx } = makeHarness(null);

    await applyMutations(prisma, DEVICE_ID, { deviceModel }, silentLogger);

    expect(tx.manufacturer.createManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({ data: [{ name: 'SUPERMICRO', slug: 'supermicro' }], skipDuplicates: true }),
    );
    expect(tx.deviceModel.createManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          { manufacturerId: 'new-manufacturer', model: 'SYS-222GS-NB3OT-ALC', slug: 'supermicro-sys-222gs-nb3ot-alc' },
        ],
        skipDuplicates: true,
      }),
    );
    expect(tx.device.update).toHaveBeenCalledWith({ where: { id: DEVICE_ID }, data: { deviceModelId: 'new-model' } });
  });

  it('links the rows a concurrent commit added first and reports no creation', async () => {
    const { prisma, tx } = makeHarness(null);
    tx.manufacturer.createManyAndReturn.mockResolvedValue([]);
    tx.deviceModel.createManyAndReturn.mockResolvedValue([]);
    tx.$queryRaw
      .mockReset()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'raced-manufacturer', name: 'Supermicro' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'raced-model' }]);

    const result = await applyMutations(prisma, DEVICE_ID, { deviceModel }, silentLogger);

    expect(result.issues).toEqual([]);
    expect(tx.device.update).toHaveBeenCalledWith({ where: { id: DEVICE_ID }, data: { deviceModelId: 'raced-model' } });
  });

  it('fails the commit when the manufacturer is neither found nor inserted', async () => {
    const { prisma, tx } = makeHarness(null);
    tx.manufacturer.createManyAndReturn.mockResolvedValue([]);
    tx.$queryRaw.mockReset().mockResolvedValue([]);

    await expect(applyMutations(prisma, DEVICE_ID, { deviceModel }, silentLogger)).rejects.toThrow(
      'Manufacturer "SUPERMICRO" is neither in the catalog nor insertable',
    );
    expect(tx.device.update).not.toHaveBeenCalled();
  });

  it('fails the commit when the device model is neither found nor inserted', async () => {
    const { prisma, tx } = makeHarness(null, { manufacturer: { id: 'supermicro-id', name: 'Supermicro' } });
    tx.deviceModel.createManyAndReturn.mockResolvedValue([]);
    tx.$queryRaw.mockResolvedValue([]);

    await expect(applyMutations(prisma, DEVICE_ID, { deviceModel }, silentLogger)).rejects.toThrow(
      'Device model "supermicro-sys-222gs-nb3ot-alc" is neither in the catalog nor insertable',
    );
    expect(tx.device.update).not.toHaveBeenCalled();
  });

  it('reports each catalog row it adds so an operator can merge a duplicate vendor', async () => {
    const { prisma } = makeHarness(null);

    const result = await applyMutations(prisma, DEVICE_ID, { deviceModel }, silentLogger);

    expect(result.issues).toEqual([
      {
        code: 'MANUFACTURER_CREATED',
        severity: 'INFO',
        collector: 'ghw_product',
        detail: `Device ${DEVICE_ID} added manufacturer "SUPERMICRO" (supermicro) to the catalog`,
      },
      {
        code: 'DEVICE_MODEL_CREATED',
        severity: 'INFO',
        collector: 'ghw_product',
        detail: `Device ${DEVICE_ID} added device model "SUPERMICRO SYS-222GS-NB3OT-ALC" (supermicro-sys-222gs-nb3ot-alc) to the catalog`,
      },
    ]);
  });

  it('reports only the model when the manufacturer is already in the catalog', async () => {
    const { prisma } = makeHarness(null, { manufacturer: { id: 'supermicro-id', name: 'Supermicro' } });

    const result = await applyMutations(prisma, DEVICE_ID, { deviceModel }, silentLogger);

    expect(result.issues.map((issue) => issue.code)).toEqual(['DEVICE_MODEL_CREATED']);
  });

  it('names no device model when the vendor holds no slug characters', async () => {
    const { prisma, tx } = makeHarness(null);

    await applyMutations(prisma, DEVICE_ID, { deviceModel: { manufacturer: '...', model: 'X' } }, silentLogger);

    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(tx.device.update).not.toHaveBeenCalled();
  });

  it('keeps a device model that is already set', async () => {
    const { prisma, tx } = makeHarness('operator-model');

    await applyMutations(prisma, DEVICE_ID, { deviceModel }, silentLogger);

    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(tx.device.update).not.toHaveBeenCalled();
  });
});
