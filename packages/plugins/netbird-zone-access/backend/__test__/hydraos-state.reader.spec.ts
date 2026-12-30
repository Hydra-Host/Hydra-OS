import { describe, expect, it, vi } from 'vitest';

import { HydraOsStateReader } from '../hydraos-state.reader';

const ZONE_ID = '11111111-1111-1111-1111-111111111111';

function makeReader(rows: unknown[]) {
  const db = { $queryRawUnsafe: vi.fn().mockResolvedValue(rows), $executeRawUnsafe: vi.fn() };
  return { reader: new HydraOsStateReader(db), db };
}

describe('HydraOsStateReader prefix reads', () => {
  it('reads the management prefixes of one zone with the zone id as the only bound parameter', async () => {
    const rows = [
      { cidr: '10.0.0.0/24', label: 'BMC Management' },
      { cidr: '10.1.0.0/22', label: 'In-Band Management' },
    ];
    const { reader, db } = makeReader(rows);

    await expect(reader.getZoneManagementPrefixes(ZONE_ID)).resolves.toEqual(rows);

    expect(db.$queryRawUnsafe).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('"Prefix"'), ZONE_ID);
    expect(db.$queryRawUnsafe.mock.calls[0]?.[0]).not.toContain(ZONE_ID);
  });

  it('reads the VPC subnets of one zone with the zone id as the only bound parameter', async () => {
    const rows = [{ cidr: '192.168.0.0/24', label: 'Common' }];
    const { reader, db } = makeReader(rows);

    await expect(reader.getZoneVpcSubnets(ZONE_ID)).resolves.toEqual(rows);

    expect(db.$queryRawUnsafe).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("pr.slug = 'common'"), ZONE_ID);
  });

  it('rejects a prefix row with no label', async () => {
    const { reader } = makeReader([{ cidr: '10.0.0.0/24' }]);

    await expect(reader.getZoneManagementPrefixes(ZONE_ID)).rejects.toThrow();
  });
});

describe('HydraOsStateReader zone reads', () => {
  const OTHER_ZONE_ID = '22222222-2222-4222-8222-222222222222';
  const DELETED = {
    id: ZONE_ID,
    name: 'zone-a',
    uuidSuffix: 'a1b2c3',
    networkType: 'FLAT',
    deletedAt: '2026-11-01T00:00:00.000Z',
    approvalState: 'APPROVED',
  };

  it('lists every active zone and the soft-deleted zones the ledger holds, with the owning organization', async () => {
    const rows = [
      { id: ZONE_ID, name: 'zone-a', organizationName: 'Acme', deletedAt: null },
      { id: OTHER_ZONE_ID, name: 'zone-b', organizationName: null, deletedAt: DELETED.deletedAt },
    ];
    const { reader, db } = makeReader(rows);

    await expect(reader.listManagedZones()).resolves.toEqual([
      rows[0],
      { ...rows[1], deletedAt: new Date(DELETED.deletedAt) },
    ]);

    expect(db.$queryRawUnsafe).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('external_id_ledger'));
    expect(db.$queryRawUnsafe.mock.calls[0]?.[0]).not.toContain('"organizationId" =');
  });

  it('reads a soft-deleted zone by id with its deletion time', async () => {
    const { reader, db } = makeReader([DELETED]);

    await expect(reader.getZoneByIdWithDeleted(ZONE_ID)).resolves.toEqual({
      ...DELETED,
      deletedAt: new Date(DELETED.deletedAt),
    });

    expect(db.$queryRawUnsafe.mock.calls[0]?.[0]).not.toContain('"deletedAt" IS NULL');
  });

  it('reads the zones of a list of ids, soft-deleted ones included, with the ids as one array parameter', async () => {
    const { reader, db } = makeReader([DELETED]);

    await expect(reader.getZonesByIdWithDeleted([ZONE_ID])).resolves.toEqual([
      { ...DELETED, deletedAt: new Date(DELETED.deletedAt) },
    ]);

    expect(db.$queryRawUnsafe).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('ANY($1::text[])'), [ZONE_ID]);
    expect(db.$queryRawUnsafe.mock.calls[0]?.[0]).not.toContain('"deletedAt" IS NULL');
  });

  it('reads the approval state with a zone that is soft-deleted or pending', async () => {
    const pending = { ...DELETED, approvalState: 'PENDING' };
    const { reader, db } = makeReader([pending]);

    await expect(reader.getZoneByIdWithDeleted(ZONE_ID)).resolves.toEqual(
      expect.objectContaining({ approvalState: 'PENDING' }),
    );
    await expect(reader.getZonesByIdWithDeleted([ZONE_ID])).resolves.toEqual([
      expect.objectContaining({ approvalState: 'PENDING' }),
    ]);

    for (const [sql] of db.$queryRawUnsafe.mock.calls) {
      expect(sql).toContain('"approvalState"');
      expect(sql).not.toContain(`"approvalState" = 'APPROVED'`);
    }
  });

  it('rejects a zone row with an approval state it does not know', async () => {
    const { reader } = makeReader([{ ...DELETED, approvalState: 'REJECTED' }]);

    await expect(reader.getZoneByIdWithDeleted(ZONE_ID)).rejects.toThrow();
  });

  it('reads only approved, live zones for the list of active zones', async () => {
    const { reader, db } = makeReader([{ ...DELETED, deletedAt: null }]);

    await expect(reader.getActiveZones()).resolves.toHaveLength(1);

    const sql = String(db.$queryRawUnsafe.mock.calls[0]?.[0]);
    expect(sql).toContain('"deletedAt" IS NULL');
    expect(sql).toContain(`"approvalState" = 'APPROVED'`);
  });

  it('reads one zone by id only when it is approved and live, and answers null for any other', async () => {
    const { reader, db } = makeReader([]);

    await expect(reader.getZoneById(ZONE_ID)).resolves.toBeNull();

    expect(db.$queryRawUnsafe).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('id = $1'), ZONE_ID);
    const sql = String(db.$queryRawUnsafe.mock.calls[0]?.[0]);
    expect(sql).toContain('"deletedAt" IS NULL');
    expect(sql).toContain(`"approvalState" = 'APPROVED'`);
  });

  it('reads nothing for an empty list of ids', async () => {
    const { reader, db } = makeReader([]);

    await expect(reader.getZonesByIdWithDeleted([])).resolves.toEqual([]);

    expect(db.$queryRawUnsafe).not.toHaveBeenCalled();
  });
});

describe('HydraOsStateReader zone controller', () => {
  const ZCTRL_ID = '55555555-5555-4555-8555-555555555555';

  it('reads a live zone controller device of the zone with the zone controller and zone ids as bound parameters', async () => {
    const { reader, db } = makeReader([{ id: ZCTRL_ID, name: 'bridge-11111-55555', inMaintenance: false }]);

    await expect(reader.getZoneZctrl(ZONE_ID, ZCTRL_ID)).resolves.toEqual({
      id: ZCTRL_ID,
      name: 'bridge-11111-55555',
      inMaintenance: false,
    });

    expect(db.$queryRawUnsafe).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('"Device"'), ZCTRL_ID, ZONE_ID);
    const sql = String(db.$queryRawUnsafe.mock.calls[0]?.[0]);
    expect(sql).toContain(`d.role::text = 'Bridge'`);
    expect(sql).toContain('d."zoneId" = $2');
    expect(sql).toContain('d."deletedAt" IS NULL');
    expect(sql).not.toContain(ZCTRL_ID);
  });

  it('answers null when no zone controller of the zone has the id', async () => {
    const { reader } = makeReader([]);

    await expect(reader.getZoneZctrl(ZONE_ID, ZCTRL_ID)).resolves.toBeNull();
  });
});

describe('HydraOsStateReader zone controller identities', () => {
  it('reads the heartbeats of one zone from the last 24 hours with the zone id and the wt0 name as bound parameters', async () => {
    const rows = [
      { instanceId: 'bridge-a', netbirdIp: '100.64.0.5', inMaintenance: false },
      { instanceId: 'bridge-b', netbirdIp: null, inMaintenance: false },
    ];
    const { reader, db } = makeReader(rows);

    await expect(reader.getZoneZctrlIdentities(ZONE_ID)).resolves.toEqual(rows);

    expect(db.$queryRawUnsafe).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('"BridgeHeartbeat"'),
      ZONE_ID,
      'wt0',
    );
    expect(db.$queryRawUnsafe.mock.calls[0]?.[0]).toContain("interval '24 hours'");
    expect(db.$queryRawUnsafe.mock.calls[0]?.[0]).toContain('m."disabledAt" IS NULL');
  });

  it('rejects a heartbeat row with no instance id', async () => {
    const { reader } = makeReader([{ netbirdIp: '100.64.0.5', inMaintenance: false }]);

    await expect(reader.getZoneZctrlIdentities(ZONE_ID)).rejects.toThrow();
  });
});
