// Proves against a live DB that the batched Gpu upsert stores device-reported strings as literal data.
// Needs DATABASE_URL with migrations applied; each case creates and removes its own devices.
import { PrismaPg } from '@prisma/adapter-pg';
import { GpuVendor } from '@repo/database';
import { randomUUID } from 'crypto';
import type { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { applyMutations } from '../apply-mutations';

const logger = {
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  verbose: vi.fn(),
} as unknown as LoggerService;

const DROP_TABLE = `'); DROP TABLE "Gpu"; --`;
const QUOTES_AND_BACKSLASHES = `back\\slash \\'; "quoted" ''doubled'' E'\\x41'`;
const PLACEHOLDER_AND_NEWLINE = `$1; SELECT pg_sleep(10)\n-- next line`;

describe.skipIf(!process.env.DATABASE_URL)('discovery batched Gpu upsert (integration, live DB)', () => {
  let prisma: PrismaClient;
  const run = randomUUID().slice(0, 8);

  const createDevice = async () => (await prisma.device.create({ data: { name: `gpu-${run}-${randomUUID()}` } })).id;

  const gpusOf = (deviceId: string) =>
    prisma.gpu.findMany({
      where: { deviceId },
      orderBy: { index: 'asc' },
      select: { index: true, model: true, serial: true, uuid: true, vendor: true },
    });

  beforeAll(() => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
  });

  afterEach(async () => {
    await prisma.device.deleteMany({ where: { name: { startsWith: `gpu-${run}-` } } });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('stores hostile model, serial and uuid strings verbatim on insert and on conflict update', async () => {
    const bystanderId = await createDevice();
    await prisma.gpu.create({ data: { deviceId: bystanderId, index: 0, model: 'NVIDIA H100', serial: 'KEEP-ME' } });
    const deviceId = await createDevice();

    await applyMutations(
      prisma,
      deviceId,
      {
        upserts: {
          gpus: [
            { index: 0, vendor: GpuVendor.NVIDIA, model: DROP_TABLE, serial: QUOTES_AND_BACKSLASHES, uuid: 'GPU-0' },
            { index: 1, vendor: GpuVendor.NVIDIA, model: 'NVIDIA H100', serial: 'S1', uuid: PLACEHOLDER_AND_NEWLINE },
          ],
        },
      },
      logger,
    );

    expect(await gpusOf(deviceId)).toEqual([
      { index: 0, vendor: GpuVendor.NVIDIA, model: DROP_TABLE, serial: QUOTES_AND_BACKSLASHES, uuid: 'GPU-0' },
      { index: 1, vendor: GpuVendor.NVIDIA, model: 'NVIDIA H100', serial: 'S1', uuid: PLACEHOLDER_AND_NEWLINE },
    ]);

    await applyMutations(
      prisma,
      deviceId,
      {
        upserts: {
          gpus: [
            { index: 0, vendor: GpuVendor.NVIDIA, model: PLACEHOLDER_AND_NEWLINE, serial: DROP_TABLE, uuid: 'GPU-0' },
            { index: 1, vendor: GpuVendor.NVIDIA, model: QUOTES_AND_BACKSLASHES, serial: 'S1', uuid: 'GPU-1' },
          ],
        },
      },
      logger,
    );

    expect(await gpusOf(deviceId)).toEqual([
      { index: 0, vendor: GpuVendor.NVIDIA, model: PLACEHOLDER_AND_NEWLINE, serial: DROP_TABLE, uuid: 'GPU-0' },
      { index: 1, vendor: GpuVendor.NVIDIA, model: QUOTES_AND_BACKSLASHES, serial: 'S1', uuid: 'GPU-1' },
    ]);
    const [{ gpuTable }] = await prisma.$queryRaw<
      { gpuTable: string | null }[]
    >`SELECT to_regclass('"Gpu"')::text AS "gpuTable"`;
    expect(gpuTable).toBe('"Gpu"');
    expect(await gpusOf(bystanderId)).toEqual([
      { index: 0, vendor: GpuVendor.NVIDIA, model: 'NVIDIA H100', serial: 'KEEP-ME', uuid: null },
    ]);
  });
});
