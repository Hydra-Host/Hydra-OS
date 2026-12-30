// Proves against a live DB that overlapping profile updates leave a display name that matches the stored first and last names.
// Real UsersService and Prisma; no session cache; the invitations service and logger are stubs.
import { createPrismaClientOptions } from '@repo/database';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { UsersService } from '../users.service';

const connectionString = process.env.DATABASE_URL;
const PREFIX = `profile-race-${randomUUID().slice(0, 8)}`;
const ROUNDS = 25;

describe.skipIf(!connectionString)('user profile concurrent writes (integration, live DB)', () => {
  let prisma: PrismaClient;
  let service: UsersService;

  beforeAll(() => {
    prisma = new PrismaClient(createPrismaClientOptions({ connectionString }));
    const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    service = new UsersService(prisma, {} as never, {} as never, null, logger as never);
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { email: { startsWith: PREFIX } } });
    await prisma.$disconnect();
  });

  it('keeps the display name equal to the stored names when a first name and a last name update overlap', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const user = await prisma.user.create({
        data: { email: `${PREFIX}-${randomUUID()}@example.com`, firstName: 'Old', lastName: 'Name', name: 'Old Name' },
      });

      await Promise.all([
        service.updateUser(user.id, { firstName: 'Ada' }),
        service.updateUser(user.id, { lastName: 'Lovelace' }),
      ]);

      const stored = await prisma.user.findUniqueOrThrow({
        where: { id: user.id },
        select: { firstName: true, lastName: true, name: true },
      });
      expect(stored).toEqual({ firstName: 'Ada', lastName: 'Lovelace', name: 'Ada Lovelace' });
    }
  });
});
