import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { changelogAuditQuery, type ChangelogAuditActor } from '../changelog-audit.js';
import { createPrismaClient, type PrismaClient } from '../index.js';
import { PG_CHECK_VIOLATION, rolledBack, type Tx } from './test-utils.js';

const connectionString = process.env.DATABASE_URL;

async function setAuditActor(tx: Tx, actor: ChangelogAuditActor): Promise<void> {
  const query = changelogAuditQuery(actor);
  await tx.$executeRawUnsafe(query.sql, ...query.args);
}

describe.skipIf(!connectionString)('DB-enforced Device invariants', () => {
  let prisma: PrismaClient;
  const createdDeviceIds: string[] = [];

  const newDevice = async (data: Parameters<PrismaClient['device']['create']>[0]['data']) => {
    const device = await prisma.device.create({ data });
    createdDeviceIds.push(device.id);
    return device;
  };

  beforeAll(() => {
    prisma = createPrismaClient({ connectionString: connectionString! });
  });

  afterAll(async () => {
    if (createdDeviceIds.length > 0) {
      await prisma.device.deleteMany({ where: { id: { in: createdDeviceIds } } });
      await prisma.changelog.deleteMany({ where: { pk: { in: createdDeviceIds } } });
    }
    await prisma.$disconnect();
  });

  describe('changelog audit trigger', () => {
    it('records a before/after/diff Changelog row when a non-secret column changes', async () => {
      const device = await newDevice({ name: 'audit-before' });
      await prisma.changelog.deleteMany({ where: { pk: device.id } });

      await prisma.device.update({ where: { id: device.id }, data: { name: 'audit-after' } });

      const rows = await prisma.changelog.findMany({ where: { pk: device.id } });
      expect(rows).toHaveLength(1);

      const entry = rows[0]!;
      expect(entry.tableName).toBe('Device');
      const before = entry.before as Record<string, unknown>;
      const after = entry.after as Record<string, unknown>;
      const diff = entry.diff as Record<string, unknown>;
      expect(before.name).toBe('audit-before');
      expect(after.name).toBe('audit-after');
      expect(diff.name).toBe('audit-after');
      expect(Object.keys(diff).sort()).toEqual(['name', 'updatedAt']);
    });

    it('does not record a Changelog row when only updatedAt changes', async () => {
      const device = await newDevice({ name: 'noop-audit' });
      await prisma.changelog.deleteMany({ where: { pk: device.id } });

      await prisma.device.update({ where: { id: device.id }, data: { name: 'noop-audit' } });

      const rows = await prisma.changelog.findMany({ where: { pk: device.id } });
      expect(rows).toHaveLength(0);
    });

    it('records the request actor and organization when the settings are set', async () => {
      await rolledBack(prisma, async (tx) => {
        await setAuditActor(tx, { actorId: 'user-1', actorType: 'UI', organizationId: 'guc-org' });
        const device = await tx.device.create({ data: { name: 'audit-actor' } });
        const entry = await tx.changelog.findFirstOrThrow({ where: { pk: device.id, tableName: 'Device' } });
        expect(entry.actorId).toBe('user-1');
        expect(entry.actorType).toBe('UI');
        expect(entry.organizationId).toBe('guc-org');
      });
    });

    it('records the database role when no actor settings are set', async () => {
      await rolledBack(prisma, async (tx) => {
        const device = await tx.device.create({ data: { name: 'audit-session' } });
        const entry = await tx.changelog.findFirstOrThrow({ where: { pk: device.id, tableName: 'Device' } });
        const sessions = await tx.$queryRaw<Array<{ session_user: string }>>`SELECT session_user`;
        expect(entry.actorId).toBe(sessions[0]?.session_user);
        expect(entry.actorType).toBe('DATABASE');
        expect(entry.organizationId).toBeNull();
      });
    });

    it('records the database role when the actor type is not a RequestSource label', async () => {
      await rolledBack(prisma, async (tx) => {
        await tx.$executeRaw`
          SELECT set_config('brokkr.actor_type', 'NOT-A-SOURCE', true), set_config('brokkr.actor_id', 'user-1', true)
        `;
        const device = await tx.device.create({ data: { name: 'audit-invalid-actor-type' } });
        const entry = await tx.changelog.findFirstOrThrow({ where: { pk: device.id, tableName: 'Device' } });
        const sessions = await tx.$queryRaw<Array<{ session_user: string }>>`SELECT session_user`;
        expect(entry.actorId).toBe(sessions[0]?.session_user);
        expect(entry.actorType).toBe('DATABASE');
      });
    });

    it('prefers the row organization over the transaction setting', async () => {
      await rolledBack(prisma, async (tx) => {
        await tx.$executeRaw`
          CREATE TEMP TABLE changelog_actor_org (
            id uuid PRIMARY KEY,
            name text,
            "organizationId" text
          )
        `;
        await tx.$executeRaw`
          CREATE TRIGGER changelog_trigger
          AFTER INSERT OR UPDATE OR DELETE ON changelog_actor_org
          FOR EACH ROW EXECUTE FUNCTION changelog_trigger_func()
        `;
        await setAuditActor(tx, { actorId: 'user-1', actorType: 'UI', organizationId: 'guc-org' });
        const inserted = await tx.$queryRaw<Array<{ id: string }>>`
          INSERT INTO changelog_actor_org (id, name, "organizationId")
          VALUES (gen_random_uuid(), 'row', 'row-org')
          RETURNING id::text AS id
        `;
        const id = inserted[0]?.id;
        if (typeof id !== 'string') throw new Error('insert returned no id');
        const entry = await tx.changelog.findFirstOrThrow({ where: { pk: id, tableName: 'changelog_actor_org' } });
        expect(entry.actorId).toBe('user-1');
        expect(entry.actorType).toBe('UI');
        expect(entry.organizationId).toBe('row-org');
      });
    });
  });

  describe('write-once role trigger', () => {
    it('rejects changing role from a non-null value with a check_violation', async () => {
      const device = await newDevice({ name: 'role-locked', role: 'Server' });

      const attempt = prisma.device.update({
        where: { id: device.id },
        data: { role: 'Bridge' },
      });

      await expect(attempt).rejects.toMatchObject({
        name: 'DriverAdapterError',
        cause: { kind: 'postgres', code: PG_CHECK_VIOLATION },
      });

      const reread = await prisma.device.findUniqueOrThrow({ where: { id: device.id } });
      expect(reread.role).toBe('Server');
    });

    it('allows a no-op role write (NEW.role = OLD.role)', async () => {
      const device = await newDevice({ name: 'role-noop', role: 'Server' });

      await expect(
        prisma.device.update({ where: { id: device.id }, data: { role: 'Server', name: 'role-noop-2' } }),
      ).resolves.toMatchObject({ role: 'Server', name: 'role-noop-2' });
    });

    it('allows assigning a role to an unassigned (NULL) device', async () => {
      const device = await newDevice({ name: 'role-unassigned' });
      expect(device.role).toBeNull();

      await expect(prisma.device.update({ where: { id: device.id }, data: { role: 'Server' } })).resolves.toMatchObject(
        { role: 'Server' },
      );
    });
  });
});

describe.skipIf(!connectionString)('API key revocation trigger', () => {
  let prisma: PrismaClient;
  const userIds: string[] = [];

  const newUser = async (label: string) => {
    const user = await prisma.user.create({
      data: { email: `revocation-${label}-${randomUUID()}@example.test`, name: label },
    });
    userIds.push(user.id);
    return user;
  };

  const newKey = (
    userId: string,
    extra: {
      name?: string;
      start?: string;
      permissions?: string;
      expiresAt?: Date;
      operatorScopeGranted?: boolean;
      enabled?: boolean;
      lastRequest?: Date;
    } = {},
  ) =>
    prisma.apiKey.create({ data: { userId, key: `hash-${randomUUID()}`, ...extra } });

  beforeAll(() => {
    prisma = createPrismaClient({ connectionString: connectionString! });
  });

  afterAll(async () => {
    if (userIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      await prisma.apiKeyRevocation.deleteMany({ where: { userId: { in: userIds } } });
    }
    await prisma.$disconnect();
  });

  it('writes one revocation row with the scope text when a key is deleted', async () => {
    const user = await newUser('single');
    const key = await newKey(user.id, {
      permissions: '{"device-secret":["access"]}',
      name: 'single',
      start: 'hyd_abc',
      operatorScopeGranted: true,
      enabled: false,
      lastRequest: new Date('2026-12-01T08:30:00.000Z'),
    });

    await prisma.apiKey.delete({ where: { id: key.id } });

    const rows = await prisma.apiKeyRevocation.findMany({ where: { keyId: key.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      keyId: key.id,
      userId: user.id,
      organizationId: key.organizationId,
      name: key.name,
      start: key.start,
      permissions: key.permissions,
      operatorScopeGranted: true,
      enabled: false,
      expiresAt: null,
      keyCreatedAt: key.createdAt,
      lastRequest: key.lastRequest,
      expired: false,
      actorId: null,
    });
  });

  it('records the session actor when the delete runs in an audited transaction', async () => {
    const user = await newUser('actor');
    const key = await newKey(user.id);

    await prisma.$transaction(async (tx) => {
      await setAuditActor(tx, { actorId: 'user-1', actorType: 'UI', organizationId: null });
      await tx.apiKey.delete({ where: { id: key.id } });
    });

    const row = await prisma.apiKeyRevocation.findFirstOrThrow({ where: { keyId: key.id } });
    expect(row.actorId).toBe('user-1');
    expect(row.actorType).toBe('UI');
  });

  it('writes a row for each key that a user delete cascades to', async () => {
    const user = await newUser('cascade');
    await newKey(user.id);
    await newKey(user.id);

    await prisma.user.delete({ where: { id: user.id } });

    expect(await prisma.apiKeyRevocation.count({ where: { userId: user.id } })).toBe(2);
  });

  it('marks a key that was past its end time as expired', async () => {
    const user = await newUser('expired');
    const key = await newKey(user.id, { expiresAt: new Date(Date.now() - 60 * 60 * 1000) });

    await prisma.apiKey.deleteMany({ where: { id: key.id } });

    const row = await prisma.apiKeyRevocation.findFirstOrThrow({ where: { keyId: key.id } });
    expect(row.expired).toBe(true);
    expect(row.actorId).toBeNull();
  });

  it('does not mark a key with a later end time as expired', async () => {
    const user = await newUser('unexpired');
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
    const key = await newKey(user.id, { expiresAt });

    await prisma.apiKey.delete({ where: { id: key.id } });

    const row = await prisma.apiKeyRevocation.findFirstOrThrow({ where: { keyId: key.id } });
    expect(row).toMatchObject({ expired: false, expiresAt: key.expiresAt });
  });
});

describe.skipIf(!connectionString)('Secret reveal grant approval check', () => {
  let prisma: PrismaClient;

  const approvedAt = new Date('2026-12-18T10:00:00.000Z');
  const dayMs = 24 * 60 * 60 * 1000;
  const base = { zoneId: 'zone-1', reason: 'rack move', requestedById: 'staff-1', requestedByEmail: 'a@example.test' };

  beforeAll(() => {
    prisma = createPrismaClient({ connectionString: connectionString! });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  const refused = (data: Partial<Parameters<PrismaClient['secretRevealGrant']['create']>[0]['data']>) =>
    expect(
      rolledBack(prisma, (tx) => tx.secretRevealGrant.create({ data: { ...base, ...data } })),
    ).rejects.toMatchObject({ cause: { kind: 'postgres', code: PG_CHECK_VIOLATION } });

  it('accepts a grant that is not approved and an approved grant with every field', async () => {
    await rolledBack(prisma, async (tx) => {
      await tx.secretRevealGrant.create({ data: base });
      await tx.secretRevealGrant.create({
        data: {
          ...base,
          approvedById: 'staff-2',
          approvedByEmail: 'b@example.test',
          approvedAt,
          expiresAt: new Date(approvedAt.getTime() + 4 * 60 * 60 * 1000),
        },
      });
      await tx.secretRevealGrant.create({
        data: {
          ...base,
          approvedById: 'staff-2',
          approvedByEmail: 'b@example.test',
          approvedAt,
          expiresAt: new Date(approvedAt.getTime() + dayMs),
        },
      });
    });
  });

  it('refuses a window longer than 24 hours', async () => {
    await refused({
      approvedById: 'staff-2',
      approvedByEmail: 'b@example.test',
      approvedAt,
      expiresAt: new Date(approvedAt.getTime() + dayMs + 1),
    });
  });

  it('refuses an end time that is not after the approval', async () => {
    await refused({
      approvedById: 'staff-2',
      approvedByEmail: 'b@example.test',
      approvedAt,
      expiresAt: approvedAt,
    });
  });

  it('refuses an approved grant with no end time', async () => {
    await refused({ approvedById: 'staff-2', approvedByEmail: 'b@example.test', approvedAt, expiresAt: null });
  });

  it('refuses an approved grant with no approver', async () => {
    await refused({
      approvedById: null,
      approvedAt,
      expiresAt: new Date(approvedAt.getTime() + 60 * 60 * 1000),
    });
  });

  it('refuses the requester as approver', async () => {
    await refused({
      approvedById: base.requestedById,
      approvedByEmail: base.requestedByEmail,
      approvedAt,
      expiresAt: new Date(approvedAt.getTime() + 60 * 60 * 1000),
    });
  });
});
