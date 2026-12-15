// Proves against a live DB that the device model fill matches catalog rows by slug, then by trimmed lower-case name.
// Needs DATABASE_URL with migrations applied; each case creates and removes its own devices and catalog rows.
import { PrismaPg } from '@prisma/adapter-pg';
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

describe.skipIf(!process.env.DATABASE_URL)('discovery device model fill (integration, live DB)', () => {
  let prisma: PrismaClient;
  const run = randomUUID().slice(0, 8);
  const vendor = `Acme ${run}`;
  const vendorSlug = `acme-${run}`;

  const createDevice = async () => (await prisma.device.create({ data: { name: `dm-${run}-${randomUUID()}` } })).id;

  const fill = (deviceId: string, manufacturer: string, model: string) =>
    applyMutations(prisma, deviceId, { deviceModel: { manufacturer, model } }, logger);

  const linkedModel = async (deviceId: string) =>
    (
      await prisma.device.findUniqueOrThrow({
        where: { id: deviceId },
        select: { deviceModel: { select: { id: true, manufacturerId: true, slug: true } } },
      })
    ).deviceModel;

  beforeAll(() => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
  });

  afterEach(async () => {
    await prisma.device.deleteMany({ where: { name: { startsWith: `dm-${run}-` } } });
    await prisma.deviceModel.deleteMany({ where: { manufacturer: { name: { contains: run } } } });
    await prisma.manufacturer.deleteMany({ where: { name: { contains: run } } });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('links the catalog model whose slug matches', async () => {
    const manufacturer = await prisma.manufacturer.create({ data: { name: vendor, slug: vendorSlug } });
    const model = await prisma.deviceModel.create({
      data: { manufacturerId: manufacturer.id, model: 'Renamed X1', slug: `${vendorSlug}-x1` },
    });
    const deviceId = await createDevice();

    const result = await fill(deviceId, vendor, 'X1');

    expect((await linkedModel(deviceId))?.id).toBe(model.id);
    expect(result.issues).toEqual([]);
  });

  it('matches a manufacturer and a model that hold no slug by their names, whatever the case and padding', async () => {
    const manufacturer = await prisma.manufacturer.create({ data: { name: vendor } });
    const model = await prisma.deviceModel.create({ data: { manufacturerId: manufacturer.id, model: 'X1' } });
    const deviceId = await createDevice();

    const result = await fill(deviceId, `  ${vendor.toUpperCase()} `, ' x1 ');

    expect((await linkedModel(deviceId))?.id).toBe(model.id);
    expect(result.issues).toEqual([]);
  });

  it('prefers the manufacturer matched by slug over another matched by name', async () => {
    const bySlug = await prisma.manufacturer.create({ data: { name: `Acme Holdings ${run}`, slug: vendorSlug } });
    await prisma.manufacturer.create({ data: { name: vendor, slug: `other-${run}` } });
    const deviceId = await createDevice();

    await fill(deviceId, vendor, 'X1');

    expect((await linkedModel(deviceId))?.manufacturerId).toBe(bySlug.id);
  });

  it('adds the manufacturer and the model when the catalog holds neither', async () => {
    const deviceId = await createDevice();

    const result = await fill(deviceId, vendor, 'X1');

    expect((await linkedModel(deviceId))?.slug).toBe(`${vendorSlug}-x1`);
    expect(result.issues.map((issue) => issue.code)).toEqual(['MANUFACTURER_CREATED', 'DEVICE_MODEL_CREATED']);
  });

  it('commits every device when several discover the same new vendor at once', async () => {
    const deviceIds = await Promise.all(Array.from({ length: 6 }, createDevice));

    await Promise.all(deviceIds.map((deviceId) => fill(deviceId, vendor, 'X1')));

    const modelIds = await Promise.all(deviceIds.map(async (deviceId) => (await linkedModel(deviceId))?.id));
    expect(new Set(modelIds).size).toBe(1);
    expect(modelIds[0]).toBeDefined();
    expect(await prisma.manufacturer.count({ where: { name: vendor } })).toBe(1);
  });
});
