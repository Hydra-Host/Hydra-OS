import { getPluginConfigToken, PLUGIN_PRISMA_CLIENT } from '@hydrahost/plugin-sdk';
import { Test } from '@nestjs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { RedisCloudDatabaseNotActiveError } from '../rediscloud-api-client';
import { ZoneAclLedgerRepository } from '../zone-acl-ledger.repository';
import { type EnsureZoneSecretOutcome, ZoneAclProvisionerService } from '../zone-acl-provisioner.service';
import { ReconcileStoppedError, ZoneAclReconciler, type ReconcileProgress } from '../zone-acl-reconciler.service';

function ledgerRow(zoneId: string, state: 'pending' | 'active' | 'torn_down' | 'failed') {
  return {
    zoneId,
    userId: 'u',
    roleId: 'r',
    ruleId: 'x',
    wrappedPassword: 'p',
    wrappedEncKey: 'k',
    state,
  };
}

const target = { subscriptionId: 7, databaseId: 8, planType: 'pro' as const };

async function makeReconciler(opts: {
  zones: { id: string }[];
  registeredZoneIds?: string[];
  ledger?: ReturnType<typeof ledgerRow>[];
  resolveTarget?: () => Promise<{ subscriptionId: number; databaseId: number }>;
  listExistingZoneAcls?: () => Promise<Map<string, unknown>>;
  provisionZone?: (zoneId: string, existing?: unknown, signal?: AbortSignal) => Promise<string>;
  deactivateZone?: (zoneId: string, signal?: AbortSignal) => Promise<void>;
  ensureZoneSecret?: (zoneId: string, actor: unknown) => Promise<EnsureZoneSecretOutcome>;
  mode?: 'plan' | 'apply';
}) {
  const registeredZoneIds = opts.registeredZoneIds ?? opts.zones.map((zone) => zone.id);
  const db = {
    zone: { findMany: vi.fn().mockResolvedValue(opts.zones) },
    zoneRegistrationToken: { findMany: vi.fn().mockResolvedValue(registeredZoneIds.map((zoneId) => ({ zoneId }))) },
  };
  const provisioner = {
    resolveTarget: vi.fn(opts.resolveTarget ?? (async () => target)),
    listExistingZoneAcls: vi.fn(opts.listExistingZoneAcls ?? (async () => new Map())),
    provisionZone: vi.fn(opts.provisionZone ?? (async () => 'created')),
    updateOutdatedRule: vi.fn(async () => undefined),
    deactivateZone: vi.fn(opts.deactivateZone ?? (async () => undefined)),
    ensureZoneSecret: vi.fn(opts.ensureZoneSecret ?? (async () => 'written')),
  };
  const repository = { listAll: vi.fn().mockResolvedValue(opts.ledger ?? []) };

  const moduleRef = await Test.createTestingModule({
    providers: [
      ZoneAclReconciler,
      { provide: PLUGIN_PRISMA_CLIENT, useValue: db },
      { provide: ZoneAclProvisionerService, useValue: provisioner },
      { provide: ZoneAclLedgerRepository, useValue: repository },
      { provide: getPluginConfigToken('rediscloud-zone-acl'), useValue: { mode: opts.mode ?? 'apply' } },
    ],
  }).compile();

  return { reconciler: moduleRef.get(ZoneAclReconciler), db, provisioner, repository };
}

describe('ZoneAclReconciler.reconcile', () => {
  beforeEach(() => vi.clearAllMocks());

  it('reports the mode the pass ran in', async () => {
    const apply = await makeReconciler({ zones: [{ id: 'zone-1' }] });
    const plan = await makeReconciler({ zones: [{ id: 'zone-1' }], mode: 'plan' });

    await expect(apply.reconciler.reconcile()).resolves.toMatchObject({ mode: 'apply' });
    await expect(plan.reconciler.reconcile()).resolves.toMatchObject({ mode: 'plan', createdZoneIds: ['zone-1'] });
  });

  it('provisions every active zone and reports the newly created ids', async () => {
    const { reconciler, provisioner } = await makeReconciler({ zones: [{ id: 'zone-1' }, { id: 'zone-2' }] });

    const result = await reconciler.reconcile();

    expect(provisioner.provisionZone).toHaveBeenCalledWith('zone-1', undefined, undefined, expect.any(Function));
    expect(provisioner.provisionZone).toHaveBeenCalledWith('zone-2', undefined, undefined, expect.any(Function));
    expect(result.createdZoneIds).toEqual(['zone-1', 'zone-2']);
    expect(result.adoptedZoneIds).toEqual([]);
    expect(result.deactivatedZoneIds).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  it('lists existing RedisCloud ACLs once per pass and records the zones it adopts', async () => {
    const existingAcls = new Map([['zone-1', { userId: 30, roleId: 20, ruleId: 10 }]]);
    const { reconciler, provisioner } = await makeReconciler({
      zones: [{ id: 'zone-1' }, { id: 'zone-2' }],
      listExistingZoneAcls: async () => existingAcls,
      provisionZone: async (zoneId) => (zoneId === 'zone-1' ? 'adopted' : 'created'),
    });

    const result = await reconciler.reconcile();

    expect(provisioner.listExistingZoneAcls).toHaveBeenCalledOnce();
    expect(provisioner.provisionZone).toHaveBeenCalledWith('zone-1', existingAcls.get('zone-1'), undefined, expect.any(Function));
    expect(provisioner.provisionZone).toHaveBeenCalledWith('zone-2', undefined, undefined, expect.any(Function));
    expect(result.adoptedZoneIds).toEqual(['zone-1']);
    expect(result.createdZoneIds).toEqual(['zone-2']);
  });

  it('lists existing ACLs even when every live zone already has an active ledger row', async () => {
    const { reconciler, provisioner } = await makeReconciler({
      zones: [{ id: 'zone-1' }, { id: 'zone-2' }],
      ledger: [ledgerRow('zone-1', 'active'), ledgerRow('zone-2', 'active')],
    });

    await reconciler.reconcile();

    expect(provisioner.listExistingZoneAcls).toHaveBeenCalledOnce();
    expect(provisioner.provisionZone).not.toHaveBeenCalled();
  });

  it('lists existing ACLs for drift when there are no live zones', async () => {
    const { reconciler, provisioner } = await makeReconciler({ zones: [] });

    await reconciler.reconcile();

    expect(provisioner.listExistingZoneAcls).toHaveBeenCalledOnce();
  });

  it('records one run-scoped error when listing for drift fails with no pending zones', async () => {
    const { reconciler } = await makeReconciler({
      zones: [{ id: 'zone-1' }],
      ledger: [ledgerRow('zone-1', 'active')],
      listExistingZoneAcls: async () => {
        throw new Error('RedisCloud is unreachable');
      },
    });

    const result = await reconciler.reconcile();

    expect(result.errors).toEqual([
      { zoneId: '*', message: 'Could not list RedisCloud ACLs for drift: RedisCloud is unreachable' },
    ]);
    expect(result.drift).toEqual([]);
  });

  it('records a plain error for every pending zone only and provisions nothing when listing existing ACLs fails', async () => {
    const { reconciler, provisioner } = await makeReconciler({
      zones: [{ id: 'zone-1' }, { id: 'zone-2' }],
      ledger: [ledgerRow('zone-2', 'active'), ledgerRow('zone-gone', 'active')],
      listExistingZoneAcls: async () => {
        throw new Error('RedisCloud is unreachable');
      },
    });

    const result = await reconciler.reconcile();

    expect(provisioner.provisionZone).not.toHaveBeenCalled();
    expect(result.createdZoneIds).toEqual([]);
    expect(result.adoptedZoneIds).toEqual([]);
    expect(result.errors).toEqual([{ zoneId: 'zone-1', message: 'RedisCloud is unreachable' }]);
    expect(result.deactivatedZoneIds).toEqual(['zone-gone']);
  });

  it('deactivates active ledger rows whose zone is no longer active', async () => {
    const { reconciler, provisioner } = await makeReconciler({
      zones: [{ id: 'zone-1' }],
      ledger: [ledgerRow('zone-1', 'active'), ledgerRow('zone-gone', 'active')],
    });

    const result = await reconciler.reconcile();

    expect(provisioner.deactivateZone).toHaveBeenCalledExactlyOnceWith('zone-gone', undefined);
    expect(result.deactivatedZoneIds).toEqual(['zone-gone']);
  });

  it('tears down a pending ledger row whose zone is no longer active', async () => {
    const { reconciler, provisioner } = await makeReconciler({
      zones: [{ id: 'zone-1' }],
      ledger: [ledgerRow('zone-1', 'active'), ledgerRow('zone-gone', 'pending')],
    });

    const result = await reconciler.reconcile();

    expect(provisioner.deactivateZone).toHaveBeenCalledExactlyOnceWith('zone-gone', undefined);
    expect(result.deactivatedZoneIds).toEqual(['zone-gone']);
  });

  it('provisions a live zone whose ledger row is pending so its credential is finished', async () => {
    const existingAcls = new Map([['zone-1', { userId: 30, roleId: 20, ruleId: 10 }]]);
    const { reconciler, provisioner } = await makeReconciler({
      zones: [{ id: 'zone-1' }],
      ledger: [ledgerRow('zone-1', 'pending')],
      listExistingZoneAcls: async () => existingAcls,
    });

    const result = await reconciler.reconcile();

    expect(provisioner.provisionZone).toHaveBeenCalledExactlyOnceWith('zone-1', existingAcls.get('zone-1'), undefined, expect.any(Function));
    expect(provisioner.deactivateZone).not.toHaveBeenCalled();
    expect(result.createdZoneIds).toEqual(['zone-1']);
  });

  it('does not deactivate ledger rows already torn down', async () => {
    const { reconciler, provisioner } = await makeReconciler({
      zones: [{ id: 'zone-1' }],
      ledger: [ledgerRow('zone-gone', 'torn_down')],
    });

    const result = await reconciler.reconcile();

    expect(provisioner.deactivateZone).not.toHaveBeenCalled();
    expect(result.deactivatedZoneIds).toEqual([]);
  });

  it('collects per-zone provisioner errors without aborting the loop', async () => {
    const { reconciler, provisioner } = await makeReconciler({
      zones: [{ id: 'zone-1' }, { id: 'zone-2' }, { id: 'zone-3' }],
      provisionZone: async (zoneId) => {
        if (zoneId === 'zone-2') throw new Error('rediscloud unreachable');
        return 'created';
      },
    });

    const result = await reconciler.reconcile();

    expect(provisioner.provisionZone).toHaveBeenCalledTimes(3);
    expect(result.createdZoneIds).toEqual(['zone-1', 'zone-3']);
    expect(result.errors).toEqual([{ zoneId: 'zone-2', message: 'rediscloud unreachable' }]);
  });

  it('provisions only zones without an active ledger row, resolving the target once per run', async () => {
    const { reconciler, provisioner } = await makeReconciler({
      zones: [{ id: 'zone-1' }, { id: 'zone-2' }, { id: 'zone-3' }],
      ledger: [ledgerRow('zone-1', 'active')],
    });

    const result = await reconciler.reconcile();

    expect(provisioner.resolveTarget).toHaveBeenCalledTimes(1);
    expect(provisioner.provisionZone).toHaveBeenCalledTimes(2);
    expect(provisioner.provisionZone).toHaveBeenCalledWith('zone-2', undefined, undefined, expect.any(Function));
    expect(provisioner.provisionZone).toHaveBeenCalledWith('zone-3', undefined, undefined, expect.any(Function));
    expect(result.createdZoneIds).toEqual(['zone-2', 'zone-3']);
    expect(provisioner.deactivateZone).not.toHaveBeenCalled();
  });

  it('skips target resolution when every zone already has an active ledger row', async () => {
    const { reconciler, provisioner } = await makeReconciler({
      zones: [{ id: 'zone-1' }],
      ledger: [ledgerRow('zone-1', 'active')],
      listExistingZoneAcls: async () => new Map([['zone-1', { userId: 30 }]]),
    });

    const result = await reconciler.reconcile();

    expect(provisioner.resolveTarget).not.toHaveBeenCalled();
    expect(provisioner.provisionZone).not.toHaveBeenCalled();
    expect(result).toEqual({
      createdZoneIds: [],
      adoptedZoneIds: [],
      deactivatedZoneIds: [],
      ruleUpdatedZoneIds: [],
      mode: 'apply',
      errors: [],
      drift: [],
    });
  });

  it('reports every pending zone as errored and provisions nothing when target resolution fails', async () => {
    const { reconciler, provisioner } = await makeReconciler({
      zones: [{ id: 'zone-1' }, { id: 'zone-2' }, { id: 'zone-3' }],
      ledger: [ledgerRow('zone-1', 'active'), ledgerRow('zone-gone', 'active')],
      resolveTarget: async () => {
        throw new Error('RedisCloud subscription not found');
      },
    });

    const result = await reconciler.reconcile();

    expect(provisioner.resolveTarget).toHaveBeenCalledTimes(1);
    expect(provisioner.listExistingZoneAcls).not.toHaveBeenCalled();
    expect(provisioner.provisionZone).not.toHaveBeenCalled();
    expect(result.createdZoneIds).toEqual([]);
    expect(result.errors).toEqual([
      { zoneId: 'zone-2', message: 'RedisCloud subscription not found' },
      { zoneId: 'zone-3', message: 'RedisCloud subscription not found' },
    ]);
    expect(result.deactivatedZoneIds).toEqual(['zone-gone']);
  });

  it('skips every remaining zone in the pass after the first database-not-active error, without calling RedisCloud again', async () => {
    const { reconciler, provisioner } = await makeReconciler({
      zones: [{ id: 'zone-1' }, { id: 'zone-2' }, { id: 'zone-3' }],
      provisionZone: async (zoneId) => {
        if (zoneId === 'zone-2') {
          throw new RedisCloudDatabaseNotActiveError(8, 180);
        }
        return 'created';
      },
    });

    const result = await reconciler.reconcile();

    expect(provisioner.provisionZone).toHaveBeenCalledTimes(2);
    expect(provisioner.provisionZone).not.toHaveBeenCalledWith('zone-3', undefined, undefined);
    expect(result.createdZoneIds).toEqual(['zone-1']);
    expect(result.errors).toEqual([
      {
        zoneId: 'zone-2',
        message: 'RedisCloud database 8 did not return to active within 180 minutes',
      },
      {
        zoneId: 'zone-3',
        message: 'Skipped: RedisCloud database 8 did not return to active within 180 minutes',
      },
    ]);
  });

  it('carries the database-blocked skip from the provision pass into the teardown pass', async () => {
    const { reconciler, provisioner } = await makeReconciler({
      zones: [{ id: 'zone-1' }, { id: 'zone-2' }],
      ledger: [ledgerRow('zone-gone', 'active')],
      provisionZone: async (zoneId) => {
        if (zoneId === 'zone-1') throw new RedisCloudDatabaseNotActiveError(8, 180);
        return 'created';
      },
    });

    const result = await reconciler.reconcile();

    expect(provisioner.provisionZone).toHaveBeenCalledTimes(1);
    expect(provisioner.deactivateZone).not.toHaveBeenCalled();
    expect(result.deactivatedZoneIds).toEqual([]);
    expect(result.errors).toEqual([
      { zoneId: 'zone-1', message: 'RedisCloud database 8 did not return to active within 180 minutes' },
      {
        zoneId: 'zone-2',
        message: 'Skipped: RedisCloud database 8 did not return to active within 180 minutes',
      },
      {
        zoneId: 'zone-gone',
        message: 'Skipped: RedisCloud database 8 did not return to active within 180 minutes',
      },
    ]);
  });

  it('scopes the zone query to the given zoneId and skips the teardown phase', async () => {
    const { reconciler, db, provisioner } = await makeReconciler({ zones: [{ id: 'zone-1' }] });

    await reconciler.reconcile({ zoneId: 'zone-1' });

    expect(db.zone.findMany).toHaveBeenCalledWith({
      where: { deletedAt: null, approvalState: 'APPROVED', organization: { suspendedAt: null }, id: 'zone-1' },
      select: { id: true },
    });
    expect(provisioner.deactivateZone).not.toHaveBeenCalled();
  });

  it('threads the abort signal into the provisioner and deactivate calls', async () => {
    const { reconciler, provisioner } = await makeReconciler({
      zones: [{ id: 'zone-1' }],
      ledger: [ledgerRow('zone-gone', 'active')],
    });
    const controller = new AbortController();

    await reconciler.reconcile({ signal: controller.signal });

    expect(provisioner.provisionZone).toHaveBeenCalledWith('zone-1', undefined, controller.signal, expect.any(Function));
    expect(provisioner.deactivateZone).toHaveBeenCalledWith('zone-gone', controller.signal);
  });

  it('reports phase, done and total through provision then teardown', async () => {
    const { reconciler } = await makeReconciler({
      zones: [{ id: 'zone-1' }],
      ledger: [ledgerRow('zone-gone', 'active')],
    });
    const progress: ReconcileProgress[] = [];

    await reconciler.reconcile({ onProgress: async (p) => void progress.push(p) });

    expect(progress).toEqual([
      { phase: 'provision', done: 0, total: 1 },
      { phase: 'provision', done: 1, total: 1 },
      { phase: 'teardown', done: 0, total: 1 },
      { phase: 'teardown', done: 1, total: 1 },
    ]);
  });

  it('does not report a teardown phase for a zone-scoped run', async () => {
    const { reconciler } = await makeReconciler({
      zones: [{ id: 'zone-1' }],
      ledger: [ledgerRow('zone-gone', 'active')],
    });
    const progress: ReconcileProgress[] = [];

    await reconciler.reconcile({ zoneId: 'zone-1', onProgress: async (p) => void progress.push(p) });

    expect(progress.every((p) => p.phase === 'provision')).toBe(true);
  });

  it('stops before provisioning the next zone once the signal is aborted, returning the partial result', async () => {
    const controller = new AbortController();
    const { reconciler, provisioner } = await makeReconciler({
      zones: [{ id: 'zone-1' }, { id: 'zone-2' }],
      provisionZone: async (zoneId) => {
        if (zoneId === 'zone-1') controller.abort(new Error('run cancelled'));
        return 'created';
      },
    });

    await expect(reconciler.reconcile({ signal: controller.signal })).rejects.toMatchObject({
      message: 'run cancelled',
      partial: {
        createdZoneIds: ['zone-1'],
        adoptedZoneIds: [],
        deactivatedZoneIds: [],
        ruleUpdatedZoneIds: [],
        errors: [],
      },
    });
    expect(provisioner.provisionZone).toHaveBeenCalledTimes(1);
  });

  it('stops immediately when the signal is already aborted before the run starts', async () => {
    const controller = new AbortController();
    controller.abort(new Error('already cancelled'));
    const { reconciler, provisioner } = await makeReconciler({ zones: [{ id: 'zone-1' }] });

    await expect(reconciler.reconcile({ signal: controller.signal })).rejects.toThrow(
      ReconcileStoppedError,
    );
    expect(provisioner.provisionZone).not.toHaveBeenCalled();
  });

  it('stops the run when onProgress itself throws', async () => {
    const { reconciler, provisioner } = await makeReconciler({ zones: [{ id: 'zone-1' }, { id: 'zone-2' }] });
    const sinkError = new Error('progress sink unavailable');

    const error = await reconciler
      .reconcile({
        onProgress: async (progress) => {
          if (progress.done === 1) throw sinkError;
        },
      })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ReconcileStoppedError);
    expect((error as ReconcileStoppedError).message).toBe('progress sink unavailable');
    expect(error).toHaveProperty('cause', sinkError);
    expect(provisioner.provisionZone).toHaveBeenCalledTimes(1);
  });

  describe('secret phase', () => {
    const actor = { userId: 'op-1', email: 'operator@example.com' };

    it('is skipped entirely without an actor (cron/event triggers)', async () => {
      const { reconciler, provisioner } = await makeReconciler({ zones: [{ id: 'zone-1' }] });

      await reconciler.reconcile();

      expect(provisioner.ensureZoneSecret).not.toHaveBeenCalled();
    });

    it('writes a zone secret for every live zone in scope, when an actor is given — a real backfill, not just this pass', async () => {
      // zone-3 is already active from a PRIOR pass — exactly what must still get backfilled.
      const { reconciler, provisioner } = await makeReconciler({
        zones: [{ id: 'zone-1' }, { id: 'zone-2' }, { id: 'zone-3' }],
        ledger: [ledgerRow('zone-3', 'active')],
        provisionZone: async (zoneId) => (zoneId === 'zone-1' ? 'adopted' : 'created'),
      });

      await reconciler.reconcile({ actor });

      expect(provisioner.ensureZoneSecret).toHaveBeenCalledTimes(3);
      expect(provisioner.ensureZoneSecret).toHaveBeenCalledWith('zone-1', actor);
      expect(provisioner.ensureZoneSecret).toHaveBeenCalledWith('zone-2', actor);
      expect(provisioner.ensureZoneSecret).toHaveBeenCalledWith('zone-3', actor);
    });

    it('scopes the backfill to the given zoneId on a per-zone run', async () => {
      const { reconciler, provisioner } = await makeReconciler({
        zones: [{ id: 'zone-1' }],
        ledger: [ledgerRow('zone-1', 'active')],
      });

      await reconciler.reconcile({ zoneId: 'zone-1', actor });

      expect(provisioner.ensureZoneSecret).toHaveBeenCalledExactlyOnceWith('zone-1', actor);
    });

    it('records no error for an adopted/no-credential zone (no_credential is not a failure)', async () => {
      const { reconciler, provisioner } = await makeReconciler({
        zones: [{ id: 'zone-1' }],
        ledger: [ledgerRow('zone-1', 'active')],
        ensureZoneSecret: async () => 'no_credential',
      });

      const result = await reconciler.reconcile({ actor });

      expect(provisioner.ensureZoneSecret).toHaveBeenCalledOnce();
      expect(result.errors).toEqual([]);
    });

    it('records a per-zone error without aborting the run when the secret write fails', async () => {
      const { reconciler, provisioner } = await makeReconciler({
        zones: [{ id: 'zone-1' }, { id: 'zone-2' }],
        ensureZoneSecret: async (zoneId) => {
          if (zoneId === 'zone-1') throw new Error('hub key dormant');
          return 'written';
        },
      });

      const result = await reconciler.reconcile({ actor });

      expect(provisioner.ensureZoneSecret).toHaveBeenCalledTimes(2);
      expect(result.createdZoneIds).toEqual(['zone-1', 'zone-2']);
      expect(result.errors).toEqual([{ zoneId: 'zone-1', message: 'hub key dormant' }]);
    });

    it('reports a secret phase after provision, before teardown', async () => {
      const { reconciler } = await makeReconciler({
        zones: [{ id: 'zone-1' }],
        ledger: [ledgerRow('zone-gone', 'active')],
      });
      const progress: ReconcileProgress[] = [];

      await reconciler.reconcile({ actor, onProgress: async (p) => void progress.push(p) });

      expect(progress).toEqual([
        { phase: 'provision', done: 0, total: 1 },
        { phase: 'provision', done: 1, total: 1 },
        { phase: 'secret', done: 0, total: 1 },
        { phase: 'secret', done: 1, total: 1 },
        { phase: 'teardown', done: 0, total: 1 },
        { phase: 'teardown', done: 1, total: 1 },
      ]);
    });
  });
});

describe('ZoneAclReconciler.reconcile registration and drift', () => {
  beforeEach(() => vi.clearAllMocks());

  it('reads only approved live zones', async () => {
    const { reconciler, db } = await makeReconciler({ zones: [] });

    await reconciler.reconcile();

    expect(db.zone.findMany).toHaveBeenCalledWith({
      where: { deletedAt: null, approvalState: 'APPROVED', organization: { suspendedAt: null } },
      select: { id: true },
    });
  });

  it('does not provision a live approved zone that has no registration token row', async () => {
    const { reconciler, provisioner } = await makeReconciler({
      zones: [{ id: 'zone-1' }, { id: 'zone-2' }],
      registeredZoneIds: ['zone-2'],
    });

    const result = await reconciler.reconcile();

    expect(provisioner.provisionZone).toHaveBeenCalledExactlyOnceWith('zone-2', undefined, undefined, expect.any(Function));
    expect(result.createdZoneIds).toEqual(['zone-2']);
  });

  it('retries the teardown of a failed row whose zone is gone', async () => {
    const { reconciler, provisioner } = await makeReconciler({
      zones: [],
      ledger: [ledgerRow('zone-gone', 'failed')],
    });

    const result = await reconciler.reconcile();

    expect(provisioner.deactivateZone).toHaveBeenCalledWith('zone-gone', undefined);
    expect(result.deactivatedZoneIds).toEqual(['zone-gone']);
  });

  it('reports one drift entry for each kind of difference', async () => {
    const { reconciler } = await makeReconciler({
      zones: [{ id: 'zone-ok' }],
      ledger: [
        ledgerRow('zone-ok', 'active'),
        ledgerRow('zone-missing-user', 'active'),
        ledgerRow('zone-torn', 'torn_down'),
      ],
      listExistingZoneAcls: async () =>
        new Map([
          ['zone-ok', { userId: 1 }],
          ['zone-torn', { userId: 2 }],
          ['zone-orphan', { userId: 3 }],
        ]),
    });

    const result = await reconciler.reconcile();

    expect(result.drift).toEqual(
      expect.arrayContaining([
        { zoneId: 'zone-missing-user', kind: 'active_without_user' },
        { zoneId: 'zone-torn', kind: 'torn_down_with_user' },
        { zoneId: 'zone-orphan', kind: 'user_without_ledger' },
      ]),
    );
    expect(result.drift).toHaveLength(3);
  });

  it('reports no drift when the ledger and RedisCloud agree', async () => {
    const { reconciler } = await makeReconciler({
      zones: [{ id: 'zone-1' }],
      ledger: [ledgerRow('zone-1', 'active'), ledgerRow('zone-torn', 'torn_down')],
      listExistingZoneAcls: async () => new Map([['zone-1', { userId: 1 }]]),
    });

    const result = await reconciler.reconcile();

    expect(result.drift).toEqual([]);
  });

  it('limits drift to the zone of a zone-scoped run', async () => {
    const { reconciler } = await makeReconciler({
      zones: [{ id: 'zone-1' }],
      ledger: [ledgerRow('zone-1', 'active'), ledgerRow('zone-other', 'active')],
      listExistingZoneAcls: async () => new Map([['zone-1', { userId: 1 }]]),
    });

    const result = await reconciler.reconcile({ zoneId: 'zone-1' });

    expect(result.drift).toEqual([]);
  });
});
