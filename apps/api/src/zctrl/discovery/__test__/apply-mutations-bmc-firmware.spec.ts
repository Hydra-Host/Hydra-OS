import type { LoggerService } from 'src/logger/logger.service';
import type { PrismaClient } from 'src/prisma/prisma.client';
import { describe, expect, it, vi } from 'vitest';
import { applyMutations } from '../apply-mutations';
import { BmcHandler } from '../collectors/bmc/bmc.handler';
import { GhwBiosHandler } from '../collectors/ghw_bios/ghw_bios.handler';
import { mergeMutations } from '../merge-mutations';

const DEVICE_ID = 'dev-1';

const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as LoggerService;

const makeHarness = () => {
  const firmwareUpsert = vi.fn();
  const $transaction = vi.fn(async (cb: (tx: unknown) => Promise<unknown>) =>
    cb({
      device: { update: vi.fn(), findUnique: vi.fn().mockResolvedValue(null) },
      deviceFirmware: { upsert: firmwareUpsert },
    }),
  );
  return { prisma: { $transaction } as unknown as PrismaClient, firmwareUpsert };
};

const bmc = new BmcHandler();
const bios = new GhwBiosHandler();

describe('discovery — bmc firmware revision', () => {
  it('stores the bmc firmware revision', async () => {
    const harness = makeHarness();
    const input = bmc.schema.parse({
      ipv4: '10.0.0.2/24',
      mac: '02:00:00:00:00:02',
      ipv6: null,
      firmwareRevision: '7.00',
      manufacturerId: 674,
      manufacturerName: 'DELL Inc',
      productId: 256,
    });

    const result = await applyMutations(harness.prisma, DEVICE_ID, await bmc.handle(input), logger);

    expect(harness.firmwareUpsert).toHaveBeenCalledTimes(1);
    expect(harness.firmwareUpsert).toHaveBeenCalledWith({
      where: { deviceId_type: { deviceId: DEVICE_ID, type: 'BMC' } },
      create: { deviceId: DEVICE_ID, type: 'BMC', vendor: 'Dell Inc.', version: '7.00' },
      update: { type: 'BMC', vendor: 'Dell Inc.', version: '7.00' },
    });
    expect(result.upsertCounts.firmwares).toBe(1);
  });

  it('keeps the bios row next to the bmc row in one run', async () => {
    const harness = makeHarness();
    const buffered = await bios.handle(
      bios.schema.parse({ bios: { vendor: 'AMI', version: 'P3.50', date: '10/27/2022' } }),
    );
    const next = await bmc.handle(
      bmc.schema.parse({
        ipv4: '10.0.0.2/24',
        mac: '02:00:00:00:00:02',
        firmwareRevision: '7.00',
        manufacturerName: 'DELL Inc',
      }),
    );

    await applyMutations(harness.prisma, DEVICE_ID, mergeMutations(buffered, next), logger);

    const types = harness.firmwareUpsert.mock.calls.map(([args]) => args.create.type).sort();
    expect(types).toEqual(['BIOS', 'BMC']);
  });

  it('leaves a stored bmc row untouched when the agent reports no revision', async () => {
    const harness = makeHarness();
    const input = bmc.schema.parse({ ipv4: '10.0.0.2/24', mac: '02:00:00:00:00:02', firmwareRevision: null });

    await applyMutations(harness.prisma, DEVICE_ID, await bmc.handle(input), logger);

    expect(harness.firmwareUpsert).not.toHaveBeenCalled();
  });
});
