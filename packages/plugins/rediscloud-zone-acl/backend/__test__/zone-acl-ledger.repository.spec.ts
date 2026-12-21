import type { PluginDb } from '@hydrahost/plugin-sdk';
import { describe, expect, it, vi } from 'vitest';

import { RedisCloudPlanModeException } from '../rediscloud-mode';
import { ZoneAclLedgerRepository } from '../zone-acl-ledger.repository';

const config = {
  apiKey: 'key',
  apiSecret: 'secret',
  apiBaseUrl: 'https://api.redislabs.com/v1',
  subscriptionName: 'sub',
  databaseName: 'db',
  kek: 'a'.repeat(64),
  adminOrganizationId: '',
};

function makeDb(mode: 'plan' | 'apply' = 'apply') {
  const db = {
    $queryRawUnsafe: vi.fn(),
    $executeRawUnsafe: vi.fn().mockResolvedValue(1),
  };
  const asPluginDb: PluginDb = db;
  return { db, repo: new ZoneAclLedgerRepository(asPluginDb, { ...config, mode }) };
}

const validRow = {
  zoneId: 'zone-1',
  userId: 'user-9',
  roleId: 'role-9',
  ruleId: 'rule-9',
  wrappedPassword: 'wrapped-pw',
  wrappedEncKey: 'wrapped-key',
  state: 'active',
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
};

describe('ZoneAclLedgerRepository', () => {
  it('findByZoneId issues a parametrized SELECT and parses the row', async () => {
    const { db, repo } = makeDb();
    db.$queryRawUnsafe.mockResolvedValue([validRow]);

    const result = await repo.findByZoneId('zone-1');

    expect(result).toEqual(validRow);
    const call = db.$queryRawUnsafe.mock.calls[0];
    if (!call) throw new Error('expected one $queryRawUnsafe call');
    const [sql, ...params] = call;
    expect(sql).toContain('WHERE zone_id = $1');
    expect(sql).toContain('plugin_rediscloud_zone_acl.zone_acl_ledger');
    expect(params).toEqual(['zone-1']);
  });

  it('findByZoneId returns null when no row exists', async () => {
    const { db, repo } = makeDb();
    db.$queryRawUnsafe.mockResolvedValue([]);

    await expect(repo.findByZoneId('zone-1')).resolves.toBeNull();
  });

  it('listAll parses the full result set', async () => {
    const { db, repo } = makeDb();
    db.$queryRawUnsafe.mockResolvedValue([validRow, { ...validRow, zoneId: 'zone-2', state: 'torn_down' }]);

    const rows = await repo.listAll();

    expect(rows).toHaveLength(2);
    expect(rows[1]?.state).toBe('torn_down');
  });

  it('findByZoneId parses a torn-down row with null ids and wrapped columns', async () => {
    const { db, repo } = makeDb();
    const tornDownRow = {
      zoneId: 'zone-1',
      userId: null,
      roleId: null,
      ruleId: null,
      wrappedPassword: null,
      wrappedEncKey: null,
      state: 'torn_down',
      updatedAt: new Date('2026-01-02T00:00:00.000Z'),
    };
    db.$queryRawUnsafe.mockResolvedValue([tornDownRow]);

    const result = await repo.findByZoneId('zone-1');

    expect(result).toEqual(tornDownRow);
    expect(result?.state).toBe('torn_down');
  });

  it('findByZoneId and listAll select updated_at as updatedAt', async () => {
    const { db, repo } = makeDb();
    db.$queryRawUnsafe.mockResolvedValue([validRow]);

    await repo.findByZoneId('zone-1');
    await repo.listAll();

    for (const call of db.$queryRawUnsafe.mock.calls) {
      expect(call[0]).toContain('updated_at       AS "updatedAt"');
    }
  });

  it('findByZoneId parses a pending row with a stored credential and no user id', async () => {
    const { db, repo } = makeDb();
    const pendingRow = { ...validRow, userId: null, state: 'pending' };
    db.$queryRawUnsafe.mockResolvedValue([pendingRow]);

    await expect(repo.findByZoneId('zone-1')).resolves.toEqual(pendingRow);
  });

  it('throws when a DB row is malformed', async () => {
    const { db, repo } = makeDb();
    db.$queryRawUnsafe.mockResolvedValue([{ ...validRow, state: 'bogus' }]);

    await expect(repo.findByZoneId('zone-1')).rejects.toThrow();
  });

  it('upsertProvisioned passes each value positionally and issues ON CONFLICT', async () => {
    const { db, repo } = makeDb();

    await repo.upsertProvisioned({
      zoneId: 'zone-1',
      userId: 'user-9',
      roleId: 'role-9',
      ruleId: 'rule-9',
      wrappedPassword: 'wrapped-pw',
      wrappedEncKey: 'wrapped-key',
    });

    const call = db.$executeRawUnsafe.mock.calls[0];
    if (!call) throw new Error('expected one $executeRawUnsafe call');
    const [sql, ...params] = call;
    expect(sql).toContain('INSERT INTO plugin_rediscloud_zone_acl.zone_acl_ledger');
    expect(sql).toContain('ON CONFLICT (zone_id) DO UPDATE SET');
    expect(sql).toContain("state = 'active'");
    expect(params).toEqual(['zone-1', 'user-9', 'role-9', 'rule-9', 'wrapped-pw', 'wrapped-key']);
    expect(sql).not.toContain('wrapped-pw');
  });

  it('upsertProvisioned with null secrets records an adopted zone via the same parameterized ON CONFLICT', async () => {
    const { db, repo } = makeDb();

    await repo.upsertProvisioned({
      zoneId: 'zone-1',
      userId: 'user-9',
      roleId: 'role-9',
      ruleId: 'rule-9',
      wrappedPassword: null,
      wrappedEncKey: null,
    });

    const call = db.$executeRawUnsafe.mock.calls[0];
    if (!call) throw new Error('expected one $executeRawUnsafe call');
    const [sql, ...params] = call;
    expect(sql).toContain('INSERT INTO plugin_rediscloud_zone_acl.zone_acl_ledger');
    expect(sql).toContain('ON CONFLICT (zone_id) DO UPDATE SET');
    expect(sql).toContain("state = 'active'");
    expect(params).toEqual(['zone-1', 'user-9', 'role-9', 'rule-9', null, null]);
  });

  it('upsertPending writes a pending row over no row or a torn-down one only', async () => {
    const { db, repo } = makeDb();

    await expect(
      repo.upsertPending({
        zoneId: 'zone-1',
        roleId: 'role-9',
        ruleId: 'rule-9',
        wrappedPassword: 'wrapped-pw',
        wrappedEncKey: 'wrapped-key',
      }),
    ).resolves.toBe(true);

    const call = db.$executeRawUnsafe.mock.calls[0];
    if (!call) throw new Error('expected one $executeRawUnsafe call');
    const [sql, ...params] = call;
    expect(sql).toContain('INSERT INTO plugin_rediscloud_zone_acl.zone_acl_ledger');
    expect(sql).toContain("VALUES ($1, NULL, $2, $3, $4, $5, 'pending')");
    expect(sql).toContain("state = 'pending'");
    expect(sql).toContain("WHERE zone_acl_ledger.state IN ('torn_down', 'failed')");
    expect(params).toEqual(['zone-1', 'role-9', 'rule-9', 'wrapped-pw', 'wrapped-key']);
    expect(sql).not.toContain('wrapped-pw');
  });

  it('upsertPending reports false when a pending or active row already holds the zone', async () => {
    const { db, repo } = makeDb();
    db.$executeRawUnsafe.mockResolvedValue(0);

    await expect(
      repo.upsertPending({
        zoneId: 'zone-1',
        roleId: 'role-9',
        ruleId: 'rule-9',
        wrappedPassword: 'wrapped-pw',
        wrappedEncKey: 'wrapped-key',
      }),
    ).resolves.toBe(false);
  });

  it('markTornDown nulls the id and wrapped columns and sets state', async () => {
    const { db, repo } = makeDb();

    await repo.markTornDown('zone-1');

    const call = db.$executeRawUnsafe.mock.calls[0];
    if (!call) throw new Error('expected one $executeRawUnsafe call');
    const [sql, ...params] = call;
    expect(sql).toContain("state = 'torn_down'");
    expect(sql).toContain('user_id = NULL');
    expect(sql).toContain('role_id = NULL');
    expect(sql).toContain('rule_id = NULL');
    expect(sql).toContain('wrapped_password = NULL');
    expect(sql).toContain('wrapped_enc_key = NULL');
    expect(sql).toContain('WHERE zone_id = $1');
    expect(params).toEqual(['zone-1']);
  });

  it('markFailed sets the state and keeps the three ids and the wrapped columns', async () => {
    const { db, repo } = makeDb();

    await repo.markFailed('zone-1');

    const call = db.$executeRawUnsafe.mock.calls[0];
    if (!call) throw new Error('expected one $executeRawUnsafe call');
    const [sql, ...params] = call;
    expect(sql).toContain("state = 'failed'");
    expect(sql).not.toContain('user_id');
    expect(sql).not.toContain('role_id');
    expect(sql).not.toContain('rule_id');
    expect(sql).not.toContain('wrapped_');
    expect(sql).toContain('WHERE zone_id = $1');
    expect(params).toEqual(['zone-1']);
  });
});

describe('ZoneAclLedgerRepository in plan mode', () => {
  const input = { zoneId: 'zone-1', userId: 'u', roleId: 'r', ruleId: 'x', wrappedPassword: 'p', wrappedEncKey: 'k' };

  it('refuses every write without reaching the database', async () => {
    const { db, repo } = makeDb('plan');

    await expect(repo.upsertProvisioned(input)).rejects.toBeInstanceOf(RedisCloudPlanModeException);
    await expect(repo.upsertPending(input)).rejects.toBeInstanceOf(RedisCloudPlanModeException);
    await expect(repo.markTornDown('zone-1')).rejects.toBeInstanceOf(RedisCloudPlanModeException);
    await expect(repo.markFailed('zone-1')).rejects.toBeInstanceOf(RedisCloudPlanModeException);

    expect(db.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('still reads', async () => {
    const { db, repo } = makeDb('plan');
    db.$queryRawUnsafe.mockResolvedValue([]);

    await expect(repo.listAll()).resolves.toEqual([]);
    await expect(repo.findByZoneId('zone-1')).resolves.toBeNull();
  });
});
