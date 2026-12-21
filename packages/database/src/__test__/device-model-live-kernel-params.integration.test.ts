// Runs the shipped migration SQL on a schema without the column, in a rolled-back transaction: it must declare the
// column, seed the two quirks the zone controller held in code, and never overwrite a list an operator already set.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClient } from '../index.js';
import { migrationSql, rolledBack, type Tx } from './test-utils.js';

const connectionString = process.env.DATABASE_URL;

const MIGRATION_SQL = migrationSql('20261221120000_device_model_live_kernel_params');

describe.skipIf(!connectionString)('device model live kernel params migration (shipped SQL)', () => {
  let prisma: PrismaClient;

  beforeAll(() => {
    prisma = createPrismaClient({ connectionString: connectionString! });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  const beforeMigration = async (tx: Tx, slugs: string[]) => {
    await tx.$executeRaw`ALTER TABLE "DeviceModel" DROP COLUMN "liveKernelParams"`;
    const manufacturer = await tx.manufacturer.create({ data: { name: `live-kernel-params-test ${Date.now()}` } });
    for (const slug of slugs) {
      await tx.$executeRaw`
        INSERT INTO "DeviceModel" ("id", "manufacturerId", "model", "slug", "updatedAt")
        VALUES (gen_random_uuid()::text, ${manufacturer.id}, ${`live-kernel-params-test ${slug}`}, ${slug}, now())
        ON CONFLICT ("slug") DO NOTHING`;
    }
  };

  const paramsOf = async (tx: Tx, slug: string) =>
    (await tx.deviceModel.findUniqueOrThrow({ where: { slug }, select: { liveKernelParams: true } })).liveKernelParams;

  it('adds the column not null with an empty list default', async () => {
    const [column] = await rolledBack(prisma, async (tx) => {
      await beforeMigration(tx, []);

      await tx.$executeRawUnsafe(MIGRATION_SQL);

      return tx.$queryRaw<Array<{ is_nullable: string; column_default: string | null; udt_name: string }>>`
        SELECT is_nullable, column_default, udt_name
        FROM information_schema.columns
        WHERE table_name = 'DeviceModel'
        AND column_name = 'liveKernelParams'`;
    });

    expect(column).toEqual({ is_nullable: 'NO', column_default: 'ARRAY[]::text[]', udt_name: '_text' });
  });

  it('seeds pci=realloc=off on the xe9780 and pci=noats on the xe9680, and leaves another model empty', async () => {
    const seeded = await rolledBack(prisma, async (tx) => {
      await beforeMigration(tx, ['poweredge-xe9780', 'poweredge-xe9680', 'live-kernel-params-test-other']);

      await tx.$executeRawUnsafe(MIGRATION_SQL);

      return {
        xe9780: await paramsOf(tx, 'poweredge-xe9780'),
        xe9680: await paramsOf(tx, 'poweredge-xe9680'),
        other: await paramsOf(tx, 'live-kernel-params-test-other'),
      };
    });

    expect(seeded).toEqual({ xe9780: ['pci=realloc=off'], xe9680: ['pci=noats'], other: [] });
  });

  it('keeps a list an operator already set when the migration runs again', async () => {
    const kept = await rolledBack(prisma, async (tx) => {
      await beforeMigration(tx, ['poweredge-xe9680']);
      await tx.$executeRawUnsafe(MIGRATION_SQL);
      await tx.deviceModel.update({
        where: { slug: 'poweredge-xe9680' },
        data: { liveKernelParams: ['intel_iommu=off'] },
      });

      await tx.$executeRawUnsafe(MIGRATION_SQL);

      return paramsOf(tx, 'poweredge-xe9680');
    });

    expect(kept).toEqual(['intel_iommu=off']);
  });
});
