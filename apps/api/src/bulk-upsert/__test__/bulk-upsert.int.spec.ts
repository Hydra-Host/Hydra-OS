// CSV bulk upsert over HTTP against a real migrated Postgres; ContextService is stubbed.
// Proves rows reach the table through COPY and that each Postgres rejection comes back with its status and SQLSTATE.
import { ForbiddenException, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { BulkUpsertErrorSchema } from '@repo/api-client';
import { createPrismaClient, type PrismaClient } from '@repo/database';
import type { ChangelogAuditActor } from '@repo/database/changelog-audit';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { ContextService } from 'src/common/context/context.service';
import { HttpExceptionFilter } from 'src/common/errors/http-exception.filter';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFreshDatabase, type FreshDatabase } from '../../__test__/fresh-database';
import { BulkUpsertController } from '../bulk-upsert.controller';
import { BulkUpsertService } from '../bulk-upsert.service';
import { BULK_UPSERT_TABLES } from '../bulk-upsert.tables';

describe('BulkUpsertController (HTTP integration)', () => {
  const actor: { current: ChangelogAuditActor | null } = { current: null };
  const context = {
    requirePermission: vi.fn(),
    get requestId() {
      return actor.current ? 'integration-request' : undefined;
    },
    resolveActor: () => actor.current,
    organizationIdOrUndefined: undefined,
    buildAuditPayload: vi.fn().mockReturnValue({
      triggeredBy: 'integration-operator',
      triggeredByEmail: 'integration-operator@example.com',
    }),
  };
  const NOW = '2026-12-11 00:00:00';
  const VLAN_HEADER =
    'id,name,vid,description,status,role,createdAt,updatedAt,deletedAt,organizationId,vrfId,zoneId,vlanGroupId,tagBridges,tagServers';
  const VRF_HEADER = 'id,name,rd,description,createdAt,updatedAt,deletedAt,organizationId,zoneId';
  let database: FreshDatabase | undefined;
  let app: INestApplication;
  let server: Server;
  let prisma: PrismaClient;
  let orgId: string;

  const upsert = (table: string, csv: string) =>
    request(server).post(`/api/v1/bulk-upsert/${table}`).set('Content-Type', 'text/csv').send(csv);
  const vlanRow = (id: string, name: string, vid: number | string, description = '', organizationId = orgId) =>
    `${id},${name},${vid},${description},ACTIVE,,${NOW},${NOW},,${organizationId},,,,t,f`;
  const vrfRow = (name: string) => `${randomUUID()},${name},,,${NOW},${NOW},,${orgId},`;
  const vlans = () => prisma.vlan.findMany({ where: { organizationId: orgId }, orderBy: { vid: 'asc' } });

  beforeAll(async () => {
    database = await createFreshDatabase('hydraos_bulk_upsert');
    prisma = createPrismaClient({ connectionString: database.url });
    const module = await Test.createTestingModule({
      controllers: [BulkUpsertController],
      providers: [
        BulkUpsertService,
        { provide: ConfigService, useValue: { getOrThrow: () => database?.url } },
        { provide: ContextService, useValue: context },
        {
          provide: `LoggerService${BulkUpsertService.name}`,
          useValue: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
        },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer();
    orgId = (await prisma.organization.create({ data: { name: `Bulk ${randomUUID()}`, tenantType: 'SupplyCustomer' } }))
      .id;
  }, 180_000);

  beforeEach(() => {
    context.requirePermission.mockReset();
    actor.current = null;
  });

  afterEach(async () => {
    await prisma.vlan.deleteMany({ where: { organizationId: orgId } });
    await prisma.vrf.deleteMany({ where: { organizationId: orgId } });
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
    await database?.drop();
  });

  it('inserts new rows and reads an unquoted empty value as null', async () => {
    const [a, b] = [randomUUID(), randomUUID()];

    await upsert('Vlan', `${VLAN_HEADER}\n${vlanRow(a, 'mgmt', 10)}\n${vlanRow(b, '"a,b"', 20, 'second')}\n`).expect(
      200,
      { table: 'Vlan', rows: 2 },
    );

    expect(await vlans()).toMatchObject([
      { id: a, name: 'mgmt', vid: 10, description: null, status: 'ACTIVE', tagBridges: true, tagServers: false },
      { id: b, name: 'a,b', vid: 20, description: 'second' },
    ]);
    expect(context.requirePermission.mock.calls).toEqual([
      ['bulk-upsert', 'write'],
      ['ipam', 'create'],
      ['ipam', 'update'],
    ]);
  });

  it('replaces every column of the row a primary key already names', async () => {
    const id = randomUUID();
    await upsert('Vlan', `${VLAN_HEADER}\n${vlanRow(id, 'old', 10, 'first')}\n`).expect(200);

    await upsert('Vlan', `${VLAN_HEADER}\n${vlanRow(id, 'new', 11)}\n`).expect(200, { table: 'Vlan', rows: 1 });

    expect(await vlans()).toMatchObject([{ id, name: 'new', vid: 11, description: null }]);
  });

  it('accepts the table columns in any order, as the header gives them', async () => {
    const id = randomUUID();
    const reversed = (line: string) => line.split(',').reverse().join(',');

    await upsert('Vlan', `${reversed(VLAN_HEADER)}\n${reversed(vlanRow(id, 'mgmt', 10))}\n`).expect(200);

    expect(await vlans()).toMatchObject([{ id, name: 'mgmt', vid: 10 }]);
  });

  it('streams a body of several megabytes, far past the json body limit', async () => {
    const streamOrg = await prisma.organization.create({
      data: { name: `Bulk stream ${randomUUID()}`, tenantType: 'SupplyCustomer' },
    });
    const rows = Array.from({ length: 30_000 }, (_, n) =>
      vlanRow(randomUUID(), `vlan-${n}`, 2 + (n % 4000), '', streamOrg.id),
    );

    await upsert('Vlan', `${VLAN_HEADER}\n${rows.join('\n')}\n`).expect(200, { table: 'Vlan', rows: 30_000 });

    await expect(prisma.vlan.count({ where: { organizationId: streamOrg.id } })).resolves.toBe(30_000);
  }, 60_000);

  it('lets the header leave out nullable columns and columns with a database default, and keeps them on update', async () => {
    const id = randomUUID();
    const header = 'id,name,vid,updatedAt,organizationId';
    await upsert('Vlan', `${VLAN_HEADER}\n${vlanRow(id, 'old', 10, 'kept')}\n`).expect(200);

    await upsert('Vlan', `${header}\n${id},new,11,${NOW},${orgId}\n${randomUUID()},fresh,12,${NOW},${orgId}\n`).expect(
      200,
      { table: 'Vlan', rows: 2 },
    );

    expect(await vlans()).toMatchObject([
      { id, name: 'new', vid: 11, description: 'kept', tagServers: false },
      { name: 'fresh', vid: 12, description: null, status: 'ACTIVE', tagServers: true },
    ]);
  });

  it.each([
    [
      'leaves out required columns that have no database default',
      'id,name,vid',
      'missing required columns: updatedAt, organizationId',
    ],
    ['names a column the table lacks', `${VLAN_HEADER},nope`, 'not in the table: nope'],
  ])('refuses a header that %s before reading any row, and names the columns', async (_case, header, named) => {
    const response = await upsert('Vlan', `${header}\n${vlanRow(randomUUID(), 'x', 10)}\n`).expect(400);

    expect(response.body.message).toContain(named);
    expect(await vlans()).toEqual([]);
  });

  it.each([
    ['an empty body', '', 'Request body is empty'],
    ['a body of blank lines', '\n\n', 'Request body is empty'],
    ['data rows with no header row', () => `${vlanRow(randomUUID(), 'x', 10)}\n`, 'First CSV row is not a header row'],
    ['a header row with no data rows', `${VLAN_HEADER}\n`, 'CSV has a header row but no data rows'],
  ])('answers %s with its own 400 message', async (_case, csv, message) => {
    const response = await upsert('Vlan', typeof csv === 'string' ? csv : csv()).expect(400);

    expect(response.body.message).toContain(message);
    expect(await vlans()).toEqual([]);
  });

  it('writes nothing when one row is rejected, and names its line in the csv, header included', async () => {
    const response = await upsert(
      'Vlan',
      `${VLAN_HEADER}\n${vlanRow(randomUUID(), 'ok', 10)}\n${vlanRow(randomUUID(), 'bad', 'ten')}\n`,
    ).expect(422);

    expect(BulkUpsertErrorSchema.parse(response.body)).toMatchObject({
      statusCode: 422,
      sqlState: '22P02',
      where: expect.stringContaining('line 3'),
    });
    expect(response.body.where).toContain('COPY Vlan');
    expect(await vlans()).toEqual([]);
  });

  it.each([
    ['a foreign key that names no row', 409, '23503', () => vlanRow(randomUUID(), 'x', 10, '', randomUUID())],
    ['a check constraint', 422, '23514', () => vlanRow(randomUUID(), 'x', 5000)],
    ['an empty value in a required column', 422, '23502', () => vlanRow(randomUUID(), '', 10)],
    [
      'two csv rows with one key',
      422,
      '21000',
      () => {
        const id = randomUUID();
        return `${vlanRow(id, 'x', 10)}\n${vlanRow(id, 'y', 11)}`;
      },
    ],
  ])('answers %s with %i and SQLSTATE %s', async (_case, status, sqlState, rows) => {
    const response = await upsert('Vlan', `${VLAN_HEADER}\n${rows()}\n`).expect(status);

    expect(response.body).toMatchObject({ statusCode: status, sqlState });
    expect(await vlans()).toEqual([]);
  });

  it('answers a unique violation on an index other than the primary key with 409 and the constraint name', async () => {
    await upsert('Vrf', `${VRF_HEADER}\n${vrfRow('Blue')}\n`).expect(200);

    const response = await upsert('Vrf', `${VRF_HEADER}\n${vrfRow('BLUE')}\n`).expect(409);

    expect(response.body).toMatchObject({ sqlState: '23505', constraint: 'Vrf_active_name_organization_unique' });
  });

  it.each([
    ['a table outside the allowlist', 'User', 'id\n1\n', 404],
    ['a header that names a column twice', 'Vlan', `${VLAN_HEADER},id\n`, 400],
    ['a body with no header row in its first 16 KiB', 'Vlan', 'x'.repeat(200_000), 400],
  ])('refuses %s before touching the table', async (_case, table, csv, status) => {
    await upsert(table, csv).expect(status);
  });

  it('finds a primary key to upsert on for every table in the allowlist', async () => {
    const keyed = await prisma.$queryRaw<{ table: string }[]>`
      SELECT t.relname AS "table"
      FROM pg_index i
      JOIN pg_class t
        ON t.oid = i.indrelid
      WHERE i.indisprimary`;

    expect(keyed.map((row) => row.table)).toEqual(expect.arrayContaining(Object.keys(BULK_UPSERT_TABLES)));
  });

  it('re-racks a device racked before only by reviving its soft-deleted row with an empty deletedAt', async () => {
    const zone = await prisma.zone.create({ data: { name: `Bulk ${randomUUID()}`, organizationId: orgId } });
    const rack = await prisma.rack.create({ data: { name: 'R1', zoneId: zone.id, organizationId: orgId } });
    const device = await prisma.device.create({
      data: { name: `bulk-${randomUUID()}`, zoneId: zone.id, supplierId: orgId },
    });
    const id = randomUUID();
    const placed = { deviceId: device.id, rackId: rack.id, position: 4, heightU: 1, face: 'FRONT' as const };
    await prisma.deviceRackAssignment.create({ data: { id, ...placed, deletedAt: new Date() } });
    const header = 'id,deviceId,rackId,position,face,heightU,updatedAt';
    const row = (rowId: string, position: number) => `${rowId},${device.id},${rack.id},${position},FRONT,1,${NOW}`;
    const placement = async () => {
      const { position, deletedAt } = await prisma.deviceRackAssignment.findUniqueOrThrow({
        where: { deviceId: device.id },
      });
      return { position: Number(position), deletedAt };
    };
    try {
      const refused = await upsert('DeviceRackAssignment', `${header}\n${row(randomUUID(), 6)}\n`).expect(409);
      expect(refused.body).toMatchObject({ sqlState: '23505', constraint: 'DeviceRackAssignment_deviceId_key' });

      await upsert('DeviceRackAssignment', `${header}\n${row(id, 6)}\n`).expect(200);
      expect(await placement()).toEqual({ position: 6, deletedAt: expect.any(Date) });

      await upsert('DeviceRackAssignment', `${header},deletedAt\n${row(id, 8)},\n`).expect(200);
      expect(await placement()).toEqual({ position: 8, deletedAt: null });
    } finally {
      await prisma.deviceRackAssignment.deleteMany({ where: { deviceId: device.id } });
      await prisma.rack.deleteMany({ where: { id: rack.id } });
      await prisma.device.deleteMany({ where: { id: device.id } });
      await prisma.zone.deleteMany({ where: { id: zone.id } });
    }
  });

  it.each([
    ['the calling actor', { actorId: randomUUID(), actorType: 'ADMIN' as const, organizationId: null }, 'ADMIN'],
    ['the database user when there is no actor', null, 'DATABASE'],
  ])('attributes the changelog row of a device upsert to %s', async (_case, caller, actorType) => {
    actor.current = caller;
    const id = randomUUID();

    await upsert('Device', `id,name,supplierId,updatedAt\n${id},bulk-${id},${orgId},${NOW}\n`).expect(200);

    const changes = await prisma.changelog.findMany({ where: { pk: id } });
    await prisma.device.deleteMany({ where: { id } });
    await prisma.changelog.deleteMany({ where: { pk: id } });
    expect(changes).toEqual([expect.objectContaining({ tableName: 'Device', actorType, ...(caller && { actorId: caller.actorId }) })]);
  });

  it.each([
    ['any table', 'Cable', 'bulk-upsert'],
    ['a port or cable table', 'Cable', 'dcim'],
    ['a device role table, which the device records guard', 'Switch', 'device'],
    ['an ipam table', 'Vlan', 'ipam'],
  ])('answers 403 for %s (%s) without the %s permission', async (_case, table, denied) => {
    context.requirePermission.mockImplementation((resource: string) => {
      if (resource === denied) throw new ForbiddenException('denied');
    });

    await upsert(table, 'id\n1\n').expect(403);

    expect(context.requirePermission).toHaveBeenCalledWith('bulk-upsert', 'write');
  });
});
