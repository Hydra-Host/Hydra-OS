import { describe, expect, it } from 'vitest';

import {
  MessageSchema,
  ReconcileResultSchema,
  RedisCloudZoneAclConfigSchema,
  RunPhaseSchema,
  RunSchema,
  RunStartedSchema,
  RunTriggerSchema,
  StatusSchema,
  ZoneListSchema,
} from '../../schemas';

const base = {
  apiKey: 'key',
  apiSecret: 'secret',
  subscriptionName: 'sub',
  databaseName: 'db',
  kek: 'a'.repeat(64),
};

describe('RedisCloudZoneAclConfigSchema.apiBaseUrl', () => {
  it('defaults to the RedisCloud https endpoint', () => {
    expect(RedisCloudZoneAclConfigSchema.parse(base).apiBaseUrl).toBe('https://api.redislabs.com/v1');
  });

  it('accepts an https override', () => {
    expect(
      RedisCloudZoneAclConfigSchema.parse({ ...base, apiBaseUrl: 'https://api.example.test/v1' }).apiBaseUrl,
    ).toBe('https://api.example.test/v1');
  });

  it.each(['http://api.redislabs.com/v1', 'http://169.254.169.254', 'ftp://api.redislabs.com', 'not a url'])(
    'rejects %s',
    (apiBaseUrl) => {
      expect(RedisCloudZoneAclConfigSchema.safeParse({ ...base, apiBaseUrl }).success).toBe(false);
    },
  );
});

const reconcileResult = {
  createdZoneIds: ['z1'],
  adoptedZoneIds: [],
  deactivatedZoneIds: ['z2'],
  ruleUpdatedZoneIds: [],
  mode: 'apply',
  errors: [],
  drift: [],
};

describe('ReconcileResultSchema', () => {
  it('accepts created, adopted and deactivated zone ids with per-zone errors', () => {
    expect(
      ReconcileResultSchema.parse({
        ...reconcileResult,
        errors: [{ zoneId: 'z3', message: 'boom' }],
      }),
    ).toEqual({
      createdZoneIds: ['z1'],
      adoptedZoneIds: [],
      deactivatedZoneIds: ['z2'],
      ruleUpdatedZoneIds: [],
      mode: 'apply',
      errors: [{ zoneId: 'z3', message: 'boom' }],
      drift: [],
    });
  });

  it('reads a result recorded before the drift report existed as having no drift', () => {
    const { drift: _drift, ...recorded } = reconcileResult;
    expect(ReconcileResultSchema.parse(recorded).drift).toEqual([]);
  });

  it('accepts each drift kind and rejects an unknown one', () => {
    const drift = [
      { zoneId: 'z1', kind: 'active_without_user' },
      { zoneId: 'z2', kind: 'user_without_ledger' },
      { zoneId: 'z3', kind: 'torn_down_with_user' },
      { zoneId: 'z4', kind: 'rule_outdated' },
    ];
    expect(ReconcileResultSchema.parse({ ...reconcileResult, drift }).drift).toEqual(drift);
    expect(
      ReconcileResultSchema.safeParse({ ...reconcileResult, drift: [{ zoneId: 'z1', kind: 'other' }] }).success,
    ).toBe(false);
  });

  it('reads a result recorded before rule rewrites existed as having rewritten none', () => {
    const { ruleUpdatedZoneIds: _ruleUpdatedZoneIds, ...recorded } = reconcileResult;
    expect(ReconcileResultSchema.parse(recorded).ruleUpdatedZoneIds).toEqual([]);
    expect(
      ReconcileResultSchema.parse({ ...reconcileResult, ruleUpdatedZoneIds: ['z1'] }).ruleUpdatedZoneIds,
    ).toEqual(['z1']);
  });

  it('reads a result recorded before plan mode existed as an apply run', () => {
    const { mode: _mode, ...recorded } = reconcileResult;
    expect(ReconcileResultSchema.parse(recorded).mode).toBe('apply');
  });

  it('keeps the adopted zone ids separate from the created ones', () => {
    const parsed = ReconcileResultSchema.parse({ ...reconcileResult, adoptedZoneIds: ['z4'] });
    expect(parsed.adoptedZoneIds).toEqual(['z4']);
    expect(parsed.createdZoneIds).toEqual(['z1']);
  });
});

describe('RunSchema', () => {
  it('accepts a full-zone manual run mid-provision', () => {
    expect(
      RunSchema.parse({
        trigger: 'manual',
        zoneId: null,
        startedAt: '2026-11-13T00:00:00.000Z',
        startedBy: 'op@brokkr.local',
        phase: 'provision',
        done: 2,
        total: 5,
      }),
    ).toEqual({
      trigger: 'manual',
      zoneId: null,
      startedAt: '2026-11-13T00:00:00.000Z',
      startedBy: 'op@brokkr.local',
      phase: 'provision',
      done: 2,
      total: 5,
    });
  });

  it('rejects an unknown trigger and a fractional done count', () => {
    const run = {
      trigger: 'manual',
      zoneId: null,
      startedAt: '2026-11-13T00:00:00.000Z',
      startedBy: null,
      phase: 'provision',
      done: 0,
      total: 5,
    };
    expect(RunSchema.safeParse({ ...run, trigger: 'automatic' }).success).toBe(false);
    expect(RunSchema.safeParse({ ...run, done: 0.5 }).success).toBe(false);
  });
});

describe('RunTriggerSchema and RunPhaseSchema', () => {
  it('accepts manual and scheduled triggers', () => {
    expect(RunTriggerSchema.parse('manual')).toBe('manual');
    expect(RunTriggerSchema.parse('scheduled')).toBe('scheduled');
    expect(RunTriggerSchema.safeParse('auto').success).toBe(false);
  });

  it('has provision, secret and teardown phases and no vault phase', () => {
    expect(RunPhaseSchema.options).toEqual(['provision', 'teardown', 'secret']);
    expect(RunPhaseSchema.safeParse('vault').success).toBe(false);
  });
});

describe('StatusSchema', () => {
  it('accepts an idle configured subsystem with a last run and no run in progress', () => {
    const status = {
      configured: true,
      subscriptionName: 'sub',
      databaseName: 'db',
      databaseStatus: 'active',
      databaseStatusError: null,
      running: null,
      cancelRequestedBy: null,
      lastRun: {
        trigger: 'scheduled',
        zoneId: null,
        startedAt: '2026-11-13T00:00:00.000Z',
        finishedAt: '2026-11-13T00:01:00.000Z',
        startedBy: null,
        failure: null,
        result: reconcileResult,
      },
    };
    expect(StatusSchema.parse(status)).toEqual(status);
  });

  it('accepts a running single-zone run with a pending cancellation', () => {
    const status = {
      configured: true,
      subscriptionName: null,
      databaseName: null,
      databaseStatus: null,
      databaseStatusError: 'rediscloud unreachable',
      running: {
        trigger: 'manual',
        zoneId: 'z1',
        startedAt: '2026-11-13T00:00:00.000Z',
        startedBy: 'op@brokkr.local',
        phase: 'teardown',
        done: 1,
        total: 1,
      },
      cancelRequestedBy: 'op@brokkr.local',
      lastRun: null,
    };
    expect(StatusSchema.parse(status).running?.zoneId).toBe('z1');
    expect(StatusSchema.parse(status).cancelRequestedBy).toBe('op@brokkr.local');
  });
});

describe('RunStartedSchema', () => {
  it('wraps the run that was started', () => {
    const run = {
      trigger: 'manual',
      zoneId: null,
      startedAt: '2026-11-13T00:00:00.000Z',
      startedBy: 'op@brokkr.local',
      phase: 'provision',
      done: 0,
      total: 3,
    };
    expect(RunStartedSchema.parse({ run })).toEqual({ run });
  });
});

describe('ZoneListSchema', () => {
  const row = {
    zoneId: 'z1',
    zoneName: 'zone one',
    uuidSuffix: 'abc12',
    deviceCount: 4,
    ledgerState: 'active',
    hasCredential: true,
    userId: '1',
    roleId: '2',
    ruleId: '3',
    ledgerUpdatedAt: '2026-11-13T00:00:00.000Z',
    lastError: null,
  };

  it('accepts live zones with their ledger state', () => {
    expect(ZoneListSchema.parse({ zones: [row] })).toEqual({ zones: [row] });
  });

  it('accepts a never-provisioned zone and a torn-down one', () => {
    const parsed = ZoneListSchema.parse({
      zones: [
        { ...row, zoneId: 'z2', ledgerState: null, hasCredential: false, userId: null, roleId: null, ruleId: null },
        { ...row, zoneId: 'z3', ledgerState: 'torn_down', hasCredential: false, lastError: 'boom' },
      ],
    });
    expect(parsed.zones).toHaveLength(2);
    expect(parsed.zones[0]?.ledgerState).toBeNull();
    expect(parsed.zones[1]?.ledgerState).toBe('torn_down');
  });

  it('accepts a pending zone', () => {
    expect(ZoneListSchema.parse({ zones: [{ ...row, ledgerState: 'pending' }] }).zones[0]?.ledgerState).toBe('pending');
  });

  it('rejects an unknown ledger state', () => {
    expect(ZoneListSchema.safeParse({ zones: [{ ...row, ledgerState: 'deleted' }] }).success).toBe(false);
  });

  it('rejects a fractional device count', () => {
    expect(ZoneListSchema.safeParse({ zones: [{ ...row, deviceCount: 1.5 }] }).success).toBe(false);
  });
});

describe('MessageSchema', () => {
  it('accepts a message payload', () => {
    expect(MessageSchema.parse({ message: 'cancelled' })).toEqual({ message: 'cancelled' });
    expect(MessageSchema.safeParse({}).success).toBe(false);
  });
});
