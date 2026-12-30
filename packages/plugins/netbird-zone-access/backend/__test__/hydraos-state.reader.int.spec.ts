import type { PluginDb } from '@hydrahost/plugin-sdk';
import { randomUUID } from 'crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { HydraOsStateReader } from '../hydraos-state.reader';
import { resetPluginSchema } from './plugin-schema';

const connectionString = process.env.DATABASE_URL;
if (connectionString === undefined || connectionString === '') {
  throw new Error('DATABASE_URL is required for the Hydra OS state reader integration test');
}

const rowsSchema = z.array(z.record(z.string(), z.unknown()));

function pluginDb(client: Client): PluginDb {
  return {
    $queryRawUnsafe: async <T>(query: string, ...values: unknown[]): Promise<T> => {
      const { rows }: { rows: unknown } = await client.query(query, values);
      return z.custom<T>((value) => rowsSchema.safeParse(value).success).parse(rows);
    },
    $executeRawUnsafe: async (query: string, ...values: unknown[]) => (await client.query(query, values)).rowCount ?? 0,
  };
}

interface PrefixFields {
  zoneId?: string;
  vrfId?: string;
  role?: 'MANAGEMENT' | 'PRIMARY' | 'COMMON';
  slug?: 'allocation' | 'management' | 'common';
  status?: 'ACTIVE' | 'RESERVED';
  deleted?: boolean;
}

interface OccupantFields {
  mgmtOnly?: boolean;
  zoneId?: string;
}

interface NicFields {
  role?: string;
  zoneId?: string;
  nicDeleted?: boolean;
}

describe('HydraOsStateReader against Postgres', () => {
  const client = new Client({ connectionString });
  const org = randomUUID();
  const zone = randomUUID();
  const otherZone = randomUUID();
  const deletedZone = randomUUID();
  const clearedZone = randomUUID();
  const pendingZone = randomUUID();
  const roleIds = new Map<string, string>();
  let reader: HydraOsStateReader;
  let bridgeA: string;
  let bridgeB: string;

  async function prefix(cidr: string, fields: PrefixFields = {}): Promise<string> {
    const id = randomUUID();
    await client.query(
      `INSERT INTO "Prefix" (id, prefix, status, role, "prefixRoleId", "zoneId", "vrfId", "organizationId", "deletedAt", "updatedAt")
       VALUES ($1, $2::cidr, $3::"PrefixStatus", $4::"IpamRole", $5, $6, $7, $8, $9, now())`,
      [
        id,
        cidr,
        fields.status ?? 'ACTIVE',
        fields.role ?? null,
        fields.slug === undefined ? null : (roleIds.get(fields.slug) ?? null),
        fields.zoneId ?? zone,
        fields.vrfId ?? null,
        org,
        fields.deleted === true ? new Date() : null,
      ],
    );
    return id;
  }

  async function occupant(address: string, deviceRole: string, fields: OccupantFields = {}): Promise<void> {
    const device = randomUUID();
    const iface = randomUUID();
    await client.query(
      `INSERT INTO "Device" (id, name, role, "zoneId", "updatedAt") VALUES ($1, $2, $3::"DeviceRole", $4, now())`,
      [device, `device-${device}`, deviceRole, fields.zoneId ?? zone],
    );
    await client.query(
      `INSERT INTO "Interface" (id, name, "deviceId", "mgmtOnly", "updatedAt") VALUES ($1, 'eth0', $2, $3, now())`,
      [iface, device, fields.mgmtOnly ?? true],
    );
    await client.query(
      `INSERT INTO "IpAddress" (id, address, "organizationId", "interfaceId", "updatedAt") VALUES ($1, $2::inet, $3, $4, now())`,
      [randomUUID(), address, org, iface],
    );
  }

  async function heartbeat(instanceId: string, ageMinutes: number, zoneId = zone): Promise<void> {
    await client.query(
      `INSERT INTO "BridgeHeartbeat"
         (id, "zoneId", "instanceId", "isLeader", "brokkrWorkerVersion", "brokkrLiveVersion",
          "osImageVersion", "firstSeenAt", "lastSeenAt")
       VALUES ($1, $2, $3, false, 'v', 'v', 'v',
         (now() AT TIME ZONE 'UTC') - $4::int * interval '1 minute',
         (now() AT TIME ZONE 'UTC') - $4::int * interval '1 minute')`,
      [randomUUID(), zoneId, instanceId, ageMinutes],
    );
  }

  async function device(name: string, nics: Record<string, string[]>, fields: NicFields = {}): Promise<string> {
    const deviceId = randomUUID();
    await client.query(
      `INSERT INTO "Device" (id, name, role, "zoneId", "updatedAt") VALUES ($1, $2, $3::"DeviceRole", $4, now())`,
      [deviceId, name, fields.role ?? 'Bridge', fields.zoneId ?? zone],
    );
    for (const [iface, addresses] of Object.entries(nics)) {
      const nic = randomUUID();
      await client.query(
        `INSERT INTO "Interface" (id, name, "deviceId", "deletedAt", "updatedAt") VALUES ($1, $2, $3, $4, now())`,
        [nic, iface, deviceId, fields.nicDeleted === true ? new Date() : null],
      );
      for (const address of addresses) {
        await client.query(
          `INSERT INTO "IpAddress" (id, address, "organizationId", "interfaceId", "updatedAt") VALUES ($1, $2::inet, $3, $4, now())`,
          [randomUUID(), address, org, nic],
        );
      }
    }
    return deviceId;
  }

  async function maintenance(deviceId: string, open: boolean): Promise<void> {
    await client.query(
      `INSERT INTO "DeviceMaintenance" (id, "deviceId", reason, "enabledBy", "disabledAt", "updatedAt")
       VALUES ($1, $2, 'upgrade', 'admin-1', $3, now())`,
      [randomUUID(), deviceId, open ? null : new Date()],
    );
  }

  beforeAll(async () => {
    await client.connect();
    await client.query('BEGIN');
    await client.query(`INSERT INTO "Organization" (id, name, "tenantType") VALUES ($1, 'Acme', 'DemandCustomer')`, [
      org,
    ]);
    await client.query(
      `INSERT INTO "Zone" (id, name, "organizationId", "updatedAt") VALUES ($1, 'z-a', $3, now()), ($2, 'z-b', $3, now())`,
      [zone, otherZone, org],
    );
    await client.query(
      `INSERT INTO "Zone" (id, name, "organizationId", "deletedAt", "updatedAt")
       VALUES ($1, 'z-gone', $3, now(), now()), ($2, 'z-cleared', $3, now(), now())`,
      [deletedZone, clearedZone, org],
    );
    await client.query(
      `INSERT INTO "Zone" (id, name, "organizationId", "approvalState", "updatedAt")
       VALUES ($1, 'z-pending', $2, 'PENDING', now())`,
      [pendingZone, org],
    );
    await resetPluginSchema(client);
    await client.query(
      `INSERT INTO plugin_netbird_zone_access.external_id_ledger (zone_id, kind, external_id) VALUES ($1, 'zoneGroup', 'g-gone')`,
      [deletedZone],
    );
    for (const slug of ['allocation', 'management', 'common']) {
      await client.query(
        `INSERT INTO "IpamPrefixVlanRole" (id, name, slug, "updatedAt") VALUES ($1, $2, $2, now()) ON CONFLICT (slug) DO NOTHING`,
        [randomUUID(), slug],
      );
      const { rows } = await client.query('SELECT id FROM "IpamPrefixVlanRole" WHERE slug = $1', [slug]);
      roleIds.set(slug, z.object({ id: z.string() }).parse(rows[0]).id);
    }

    const vrf = randomUUID();
    await client.query(
      `INSERT INTO "Vrf" (id, name, "organizationId", "updatedAt") VALUES ($1, 'tenant-vrf', $2, now())`,
      [vrf, org],
    );
    await prefix('10.1.0.0/24', { role: 'MANAGEMENT' });
    await prefix('10.1.0.0/24', { role: 'MANAGEMENT', vrfId: vrf });
    await prefix('10.2.0.0/24', { slug: 'management' });
    await prefix('10.3.0.0/24');
    await occupant('10.3.0.10/24', 'Server');
    await prefix('10.4.0.0/24');
    await occupant('10.4.0.10/24', 'Switch');
    await prefix('10.5.0.0/24');
    await occupant('10.5.0.10/24', 'PDU');
    await prefix('10.6.0.0/22', { slug: 'allocation' });
    await prefix('10.6.0.4/30');
    await prefix('10.7.0.0/24', { slug: 'allocation' });
    const tagged = await prefix('10.8.0.0/24', { role: 'MANAGEMENT' });
    const tag = randomUUID();
    await client.query(
      `INSERT INTO "Tag" (id, name, slug, "organizationId", "updatedAt") VALUES ($1, 'Customer Primary', 'customer-primary', $2, now())`,
      [tag, org],
    );
    await client.query(`INSERT INTO "TagAssignment" ("tagId", "objectType", "objectId") VALUES ($1, 'PREFIX', $2)`, [
      tag,
      tagged,
    ]);
    await prefix('10.9.0.0/25', { role: 'MANAGEMENT' });
    await prefix('fd00:10::/64', { role: 'MANAGEMENT' });
    await prefix('10.10.0.0/24', { role: 'PRIMARY' });
    await prefix('10.11.0.0/24', { role: 'MANAGEMENT', status: 'RESERVED' });
    await prefix('10.12.0.0/24', { role: 'MANAGEMENT', deleted: true });
    await prefix('10.13.0.0/24');
    await occupant('10.13.0.10/24', 'Server', { mgmtOnly: false });
    await prefix('10.14.0.0/24');
    await occupant('10.14.0.10/24', 'Server', { zoneId: otherZone });
    await prefix('10.20.0.0/24', { role: 'MANAGEMENT', zoneId: otherZone });

    await prefix('192.168.0.0/24', { slug: 'common' });
    await prefix('172.16.0.0/16', { slug: 'common' });
    await prefix('192.168.1.0/24', { slug: 'common', status: 'RESERVED' });
    await prefix('fd00:20::/64', { slug: 'common' });
    await prefix('192.168.2.0/24', { role: 'COMMON' });
    await prefix('192.168.3.0/24', { slug: 'common', deleted: true });
    await prefix('192.168.4.0/24', { slug: 'common', zoneId: otherZone });

    await heartbeat('bridge-a', 26 * 60);
    await heartbeat('bridge-a', 120);
    await heartbeat('bridge-a', 10);
    await heartbeat('bridge-b', 60);
    await heartbeat('bridge-c', 25 * 60);
    await heartbeat('bridge-d', 30);
    await heartbeat('bridge-e', 30, otherZone);
    await heartbeat('bridge-f', 15);
    await heartbeat('bridge-g', 15);
    await heartbeat('bridge-h', 15);
    await heartbeat('bridge-i', 15);

    bridgeA = await device('bridge-a', { wt0: ['100.64.0.5/16'] });
    bridgeB = await device('bridge-b', { eno1: ['10.30.0.6/24'], wt0: ['fd00:64::6/64', '100.64.0.6/16'] });
    await maintenance(bridgeA, true);
    await maintenance(bridgeA, false);
    await maintenance(bridgeB, false);
    await device('bridge-c', { wt0: ['100.64.0.7/16'] });
    await device('bridge-d', { wt0: ['100.64.0.8/16'] });
    await device('bridge-e', { wt0: ['100.64.0.9/16'] }, { zoneId: otherZone });
    await device('bridge-f', { wt0: ['100.64.0.10/16'] }, { zoneId: otherZone });
    await device('bridge-g', { wt0: ['100.64.0.11/16'] }, { role: 'Server' });
    await device('bridge-h', { wt0: ['100.64.0.12/16'] }, { nicDeleted: true });
    await device('bridge-i', { eno1: ['100.64.0.13/16'] });

    reader = new HydraOsStateReader(pluginDb(client));
  });

  afterAll(async () => {
    await client.query('ROLLBACK');
    await client.end();
  });

  it('returns each management, BMC, OOB, meter and in-band prefix once with its label, in cidr order', async () => {
    await expect(reader.getZoneManagementPrefixes(zone)).resolves.toEqual([
      { cidr: '10.1.0.0/24', label: 'Management' },
      { cidr: '10.2.0.0/24', label: 'Management' },
      { cidr: '10.3.0.0/24', label: 'BMC Management' },
      { cidr: '10.4.0.0/24', label: 'OOB Management' },
      { cidr: '10.5.0.0/24', label: 'Meters (PDUs, CDUs)' },
      { cidr: '10.6.0.0/22', label: 'In-Band Management' },
    ]);
  });

  it.each([
    ['an allocation container with no /30 carved from it', '10.7.0.0/24'],
    ['a prefix tagged customer-primary', '10.8.0.0/24'],
    ['a prefix longer than /24', '10.9.0.0/25'],
    ['a /30 carved from an allocation container', '10.6.0.4/30'],
    ['an IPv6 prefix', 'fd00:10::/64'],
    ['a PRIMARY prefix', '10.10.0.0/24'],
    ['a prefix that is not active', '10.11.0.0/24'],
    ['a soft-deleted prefix', '10.12.0.0/24'],
    ['a prefix whose only occupant is an in-band interface', '10.13.0.0/24'],
    ['a prefix whose mgmtOnly occupant is a device of another zone', '10.14.0.0/24'],
    ['a management prefix of another zone', '10.20.0.0/24'],
    ['a common subnet', '192.168.0.0/24'],
  ])('leaves out %s', async (_case, cidr) => {
    const cidrs = (await reader.getZoneManagementPrefixes(zone)).map((row) => row.cidr);

    expect(cidrs).not.toContain(cidr);
  });

  it('returns the active IPv4 common-slug subnets of the zone in address order, labelled Common', async () => {
    await expect(reader.getZoneVpcSubnets(zone)).resolves.toEqual([
      { cidr: '172.16.0.0/16', label: 'Common' },
      { cidr: '192.168.0.0/24', label: 'Common' },
    ]);
  });

  it('reads the zones of a list of ids with the soft-deleted ones, active zones first, and skips an unknown id', async () => {
    const zones = await reader.getZonesByIdWithDeleted([deletedZone, randomUUID(), zone]);

    expect(zones.map(({ id, deletedAt }) => [id, deletedAt === null])).toEqual([
      [zone, true],
      [deletedZone, false],
    ]);
  });

  it('leaves a pending zone out of the active zones and the zone read by id, and reads an approved zone', async () => {
    const active = (await reader.getActiveZones()).map((row) => row.id);

    expect(active).toContain(zone);
    expect(active).not.toContain(pendingZone);
    await expect(reader.getZoneById(zone)).resolves.toEqual(expect.objectContaining({ approvalState: 'APPROVED' }));
    await expect(reader.getZoneById(pendingZone)).resolves.toBeNull();
  });

  it('still reads a pending zone with the soft-deleted reads, with its approval state', async () => {
    await expect(reader.getZoneByIdWithDeleted(pendingZone)).resolves.toEqual(
      expect.objectContaining({ id: pendingZone, approvalState: 'PENDING' }),
    );
    const zones = await reader.getZonesByIdWithDeleted([pendingZone, zone]);
    expect(new Map(zones.map(({ id, approvalState }) => [id, approvalState]))).toEqual(
      new Map([
        [zone, 'APPROVED'],
        [pendingZone, 'PENDING'],
      ]),
    );
  });

  it('lists every active zone with its organization, and a soft-deleted zone only while the ledger holds it', async () => {
    const ours: string[] = [zone, otherZone, deletedZone, clearedZone];
    const zones = (await reader.listManagedZones()).filter((row) => ours.includes(row.id));

    expect(zones.map(({ id, organizationName, deletedAt }) => [id, organizationName, deletedAt === null])).toEqual([
      [zone, 'Acme', true],
      [otherZone, 'Acme', true],
      [deletedZone, 'Acme', false],
    ]);
  });

  it('reads a soft-deleted zone by id with its deletion time', async () => {
    await expect(reader.getZoneByIdWithDeleted(deletedZone)).resolves.toEqual(
      expect.objectContaining({ id: deletedZone, deletedAt: expect.any(Date) }),
    );
  });

  it('names each zone controller of the zone seen in the last 24 hours once, with the wt0 ipv4 of its zone controller device', async () => {
    await expect(reader.getZoneZctrlIdentities(zone)).resolves.toEqual([
      { instanceId: 'bridge-a', netbirdIp: '100.64.0.5', inMaintenance: true },
      { instanceId: 'bridge-b', netbirdIp: '100.64.0.6', inMaintenance: false },
      { instanceId: 'bridge-d', netbirdIp: '100.64.0.8', inMaintenance: false },
      { instanceId: 'bridge-f', netbirdIp: null, inMaintenance: false },
      { instanceId: 'bridge-g', netbirdIp: null, inMaintenance: false },
      { instanceId: 'bridge-h', netbirdIp: null, inMaintenance: false },
      { instanceId: 'bridge-i', netbirdIp: null, inMaintenance: false },
    ]);
  });

  it('reports a zone controller in maintenance only while one of its windows is open', async () => {
    await expect(reader.getZoneZctrl(zone, bridgeA)).resolves.toEqual({
      id: bridgeA,
      name: 'bridge-a',
      inMaintenance: true,
    });
    await expect(reader.getZoneZctrl(zone, bridgeB)).resolves.toEqual({
      id: bridgeB,
      name: 'bridge-b',
      inMaintenance: false,
    });
  });
});
