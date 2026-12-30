// Proves that every path that provisions a zone rewrites its outdated RedisCloud rule first, once.
// The real reconciler, provisioner and event subscriber run over a fake RedisCloud client and ledger.
import { randomBytes } from 'node:crypto';

import {
  getPluginConfigToken,
  type HydraOsEventHandler,
  type HydraOsEventName,
  PLUGIN_EVENT_BUS,
  PLUGIN_PRISMA_CLIENT,
  PLUGIN_REQUEST_CONTEXT,
  PLUGIN_SEALED_SECRETS,
  type PluginEventBus,
} from '@hydrahost/plugin-sdk';
import { createTestRequestContext } from '@hydrahost/plugin-sdk/testing';
import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';

import { zoneAclRuleCommands } from '../credentials';
import { wrapSecret } from '../crypto';
import { RedisCloudApiClient } from '../rediscloud-api-client';
import { ZoneAclEventSubscriber } from '../zone-acl-event-subscriber';
import { ZoneAclLedgerRepository } from '../zone-acl-ledger.repository';
import type { LedgerRow } from '../zone-acl-ledger.schemas';
import { isZoneAclRuleOutdated, ZoneAclProvisionerService } from '../zone-acl-provisioner.service';
import { ZoneAclReconciler } from '../zone-acl-reconciler.service';

const KEK_HEX = randomBytes(32).toString('hex');
const TARGET = { subscriptionId: 1, databaseId: 2 };
const ACTOR = { userId: 'op-1', email: 'operator@example.com' };

const oldRule = (zoneId: string): string => `+@all -@admin -@dangerous +keys +info ~${zoneId}:* ~results:*`;

interface FakeAcl {
  rule?: string;
  role?: { subscriptionId: number; databaseId: number }[];
  user?: boolean;
}

function ledgerRow(zoneId: string, state: LedgerRow['state'], stored = true): LedgerRow {
  return {
    zoneId,
    userId: state === 'active' ? '300' : null,
    roleId: '200',
    ruleId: '100',
    wrappedPassword: stored ? wrapSecret(KEK_HEX, zoneId, 'password', 'STORED_PASSWORD') : null,
    wrappedEncKey: stored ? wrapSecret(KEK_HEX, zoneId, 'encKey', 'STORED_ENC_KEY') : null,
    state,
    updatedAt: new Date(0),
  };
}

function makeClient(acls: Record<string, FakeAcl>) {
  const zoneIds = Object.keys(acls);
  const named = (zoneId: string, offset: number) => ({
    id: offset + zoneIds.indexOf(zoneId),
    name: `brokkr-spoke-${zoneId}`,
  });
  const zoneOfRule = (ruleId: number): string => zoneIds[ruleId - 100] ?? '';
  return {
    resolveSubscription: vi.fn().mockResolvedValue({ id: TARGET.subscriptionId, planType: 'pro' }),
    resolveDatabase: vi.fn().mockResolvedValue({ databaseId: TARGET.databaseId, publicEndpoint: 'h:1', tls: true }),
    listAclUsers: vi.fn(async () => zoneIds.filter((id) => acls[id]?.user).map((id) => named(id, 300))),
    listAclRoles: vi.fn(async () =>
      zoneIds
        .filter((id) => acls[id]?.role !== undefined)
        .map((id) => ({ ...named(id, 200), redisRules: [{ databases: acls[id]?.role ?? [] }] })),
    ),
    listAclRules: vi.fn(async () =>
      zoneIds
        .filter((id) => acls[id]?.rule !== undefined)
        .map((id) => ({ ...named(id, 100), acl: acls[id]?.rule ?? '' })),
    ),
    createAclRule: vi.fn().mockResolvedValue(900),
    updateAclRule: vi.fn(async (_ruleId: number, _name: string, _rule: string, _db: unknown, _signal?: AbortSignal) => {}),
    createAclRole: vi.fn().mockResolvedValue(901),
    createAclUser: vi.fn().mockResolvedValue(902),
    updateAclUser: vi.fn().mockResolvedValue(undefined),
    deleteAclUser: vi.fn().mockResolvedValue(undefined),
    deleteAclRole: vi.fn().mockResolvedValue(undefined),
    deleteAclRule: vi.fn().mockResolvedValue(undefined),
    zoneOfRule,
  };
}

function makeLedger(rows: LedgerRow[]) {
  const store = new Map(rows.map((row) => [row.zoneId, row]));
  return {
    store,
    findByZoneId: vi.fn(async (zoneId: string) => store.get(zoneId) ?? null),
    listAll: vi.fn(async () => [...store.values()]),
    upsertPending: vi.fn(async (input: Pick<LedgerRow, 'zoneId' | 'roleId' | 'ruleId'>) => {
      store.set(input.zoneId, { ...ledgerRow(input.zoneId, 'pending'), ...input });
      return true;
    }),
    upsertProvisioned: vi.fn(async (input: Pick<LedgerRow, 'zoneId' | 'userId' | 'roleId' | 'ruleId'>) => {
      store.set(input.zoneId, { ...ledgerRow(input.zoneId, 'active'), ...input });
    }),
    markTornDown: vi.fn(),
    markFailed: vi.fn(),
  };
}

type ProvisioningEvent = 'zone.registration-approved' | 'organization.unsuspended';

function isProvisioningEvent(event: HydraOsEventName): event is ProvisioningEvent {
  return event === 'zone.registration-approved' || event === 'organization.unsuspended';
}

async function build(opts: {
  zones: string[];
  acls: Record<string, FakeAcl>;
  ledger?: LedgerRow[];
  mode?: 'plan' | 'apply';
}) {
  const client = makeClient(opts.acls);
  const ledger = makeLedger(opts.ledger ?? []);
  const db = {
    zone: {
      findMany: vi.fn(async ({ where }: { where: { id?: string } }) =>
        opts.zones.filter((id) => where.id === undefined || where.id === id).map((id) => ({ id })),
      ),
      findUnique: vi.fn().mockResolvedValue({ deletedAt: null, organization: { suspendedAt: null } }),
    },
    zoneRegistrationToken: { findMany: vi.fn(async () => opts.zones.map((zoneId) => ({ zoneId }))) },
  };
  const handlers = new Map<ProvisioningEvent, HydraOsEventHandler<ProvisioningEvent>>();
  const on: PluginEventBus['on'] = vi.fn((event, handler) => {
    if (isProvisioningEvent(event)) handlers.set(event, handler);
    return () => undefined;
  });
  const bus: PluginEventBus = { emit: vi.fn(), on, off: vi.fn() };
  const moduleRef = await Test.createTestingModule({
    providers: [
      ZoneAclReconciler,
      ZoneAclProvisionerService,
      ZoneAclEventSubscriber,
      { provide: RedisCloudApiClient, useValue: client },
      { provide: ZoneAclLedgerRepository, useValue: ledger },
      { provide: PLUGIN_PRISMA_CLIENT, useValue: db },
      { provide: PLUGIN_EVENT_BUS, useValue: bus },
      { provide: PLUGIN_REQUEST_CONTEXT, useValue: createTestRequestContext({ userId: 'op-1' }) },
      { provide: PLUGIN_SEALED_SECRETS, useValue: { writeZoneSecret: vi.fn().mockResolvedValue({ created: false }) } },
      {
        provide: getPluginConfigToken('rediscloud-zone-acl'),
        useValue: { subscriptionName: 'sub', databaseName: 'db', kek: KEK_HEX, mode: opts.mode ?? 'apply' },
      },
    ],
  }).compile();
  moduleRef.get(ZoneAclEventSubscriber).onModuleInit();
  const rewritten = (): string[] => client.updateAclRule.mock.calls.map(([ruleId]) => client.zoneOfRule(ruleId));
  const handlerFor = (event: ProvisioningEvent): HydraOsEventHandler<ProvisioningEvent> => {
    const handler = handlers.get(event);
    if (handler === undefined) throw new Error(`no ${event} handler`);
    return handler;
  };
  const unsuspend = async (zoneIds: string[]): Promise<void> => {
    await handlerFor('organization.unsuspended')({ id: 'org-1', zoneIds });
  };
  const approveRegistration = async (zoneId: string): Promise<void> => {
    await handlerFor('zone.registration-approved')({ id: zoneId });
  };
  return { reconciler: moduleRef.get(ZoneAclReconciler), client, ledger, rewritten, unsuspend, approveRegistration };
}

const bound = [TARGET];
const complete = (zoneId: string): FakeAcl => ({ rule: oldRule(zoneId), role: bound, user: true });

describe('isZoneAclRuleOutdated', () => {
  it('does not treat the expected tokens in another order or with extra spaces as outdated', () => {
    const reordered = '  &z1:*   ~z1:*  resetchannels +info\t-@dangerous -@admin +@all ';

    expect(isZoneAclRuleOutdated('z1', { ruleId: 1, ruleAcl: zoneAclRuleCommands('z1') })).toBe(false);
    expect(isZoneAclRuleOutdated('z1', { ruleId: 1, ruleAcl: reordered })).toBe(false);
  });

  it.each([
    ['the old shared-results rule', oldRule('z1')],
    ['a rule with one extra grant', `${zoneAclRuleCommands('z1')} ~results:*`],
    ['a rule without resetchannels', '+@all -@admin -@dangerous +info ~z1:* &z1:*'],
    ['a rule for another zone', zoneAclRuleCommands('z2')],
    ['a rule with no known text', undefined],
  ])('treats %s as outdated', (_name, ruleAcl) => {
    expect(isZoneAclRuleOutdated('z1', { ruleId: 1, ruleAcl })).toBe(true);
  });

  it('has nothing to rewrite for a zone with no rule', () => {
    expect(isZoneAclRuleOutdated('z1', undefined)).toBe(false);
    expect(isZoneAclRuleOutdated('z1', { userId: 3 })).toBe(false);
  });
});

describe('outdated RedisCloud zone rules', () => {
  const mixed = () => ({
    zones: ['active', 'adopted', 'resumed', 'current'],
    acls: {
      active: complete('active'),
      adopted: complete('adopted'),
      resumed: { rule: oldRule('resumed'), role: bound },
      current: { rule: zoneAclRuleCommands('current'), role: bound, user: true },
    },
    ledger: [ledgerRow('active', 'active'), ledgerRow('resumed', 'pending'), ledgerRow('current', 'active')],
  });

  it.each([
    ['no actor', undefined],
    ['an actor', ACTOR],
  ])('are each rewritten once by a pass with %s: active, adopted and resumed zones', async (_name, actor) => {
    const { reconciler, client, rewritten } = await build(mixed());

    const result = await reconciler.reconcile({ actor });

    expect(rewritten()).toEqual(['active', 'adopted', 'resumed']);
    expect(client.updateAclRule).toHaveBeenCalledWith(
      100,
      'brokkr-spoke-active',
      '+@all -@admin -@dangerous +info resetchannels ~active:* &active:*',
      expect.objectContaining(TARGET),
      undefined,
    );
    expect(result.ruleUpdatedZoneIds).toEqual(['active', 'adopted', 'resumed']);
    expect(result.adoptedZoneIds).toEqual(['adopted']);
    expect(result.createdZoneIds).toEqual(['resumed']);
    expect(result.errors).toEqual([]);
    expect(result.drift.filter(({ kind }) => kind === 'rule_outdated').map(({ zoneId }) => zoneId)).toEqual([
      'active',
      'adopted',
      'resumed',
    ]);
  });

  it('are rewritten before the user of a resumed zone is created', async () => {
    const { reconciler, client } = await build(mixed());

    await reconciler.reconcile();

    const putOrder = client.updateAclRule.mock.invocationCallOrder[2] ?? Infinity;
    expect(putOrder).toBeLessThan(client.createAclUser.mock.invocationCallOrder[0] ?? 0);
  });

  it('leave a resumed zone with no user, no password and its ledger row as it was when the rewrite fails', async () => {
    const pending = ledgerRow('resumed', 'pending');
    const { reconciler, client, ledger } = await build({
      zones: ['resumed'],
      acls: { resumed: { rule: oldRule('resumed'), role: bound, user: true } },
      ledger: [pending],
    });
    client.updateAclRule.mockRejectedValue(new Error('RedisCloud task failed'));

    const result = await reconciler.reconcile();

    expect(result.errors).toEqual([{ zoneId: 'resumed', message: expect.stringContaining('RedisCloud task failed') }]);
    expect(result.ruleUpdatedZoneIds).toEqual([]);
    expect(result.createdZoneIds).toEqual([]);
    expect(client.createAclUser).not.toHaveBeenCalled();
    expect(client.updateAclUser).not.toHaveBeenCalled();
    expect(ledger.upsertPending).not.toHaveBeenCalled();
    expect(ledger.upsertProvisioned).not.toHaveBeenCalled();
    expect(ledger.store.get('resumed')).toEqual(pending);
  });

  it('are updated before organization.unsuspended creates the user of the zone', async () => {
    const { client, unsuspend } = await build({ zones: ['z1'], acls: { z1: { rule: oldRule('z1'), role: bound } } });

    await unsuspend(['z1']);

    expect(client.updateAclRule).toHaveBeenCalledTimes(1);
    expect(client.createAclUser).toHaveBeenCalledTimes(1);
    expect(client.updateAclRule.mock.invocationCallOrder[0] ?? Infinity).toBeLessThan(
      client.createAclUser.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('stop organization.unsuspended from creating the user when the rule update fails', async () => {
    const { client, ledger, unsuspend } = await build({
      zones: ['z1'],
      acls: { z1: { rule: oldRule('z1'), role: bound } },
    });
    client.updateAclRule.mockRejectedValue(new Error('RedisCloud task failed'));

    await unsuspend(['z1']);

    expect(client.createAclUser).not.toHaveBeenCalled();
    expect(ledger.store.size).toBe(0);
  });

  it('are updated before zone.registration-approved creates the user of the zone', async () => {
    const { client, approveRegistration } = await build({
      zones: ['z1'],
      acls: { z1: { rule: oldRule('z1'), role: bound } },
    });

    await approveRegistration('z1');

    expect(client.updateAclRule).toHaveBeenCalledTimes(1);
    expect(client.createAclUser).toHaveBeenCalledTimes(1);
    expect(client.updateAclRule.mock.invocationCallOrder[0] ?? Infinity).toBeLessThan(
      client.createAclUser.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('stop zone.registration-approved from creating or adopting the user when the rule update fails', async () => {
    const { client, ledger, approveRegistration } = await build({
      zones: ['z1', 'z2'],
      acls: { z1: { rule: oldRule('z1'), role: bound }, z2: complete('z2') },
    });
    client.updateAclRule.mockRejectedValue(new Error('RedisCloud task failed'));

    await approveRegistration('z1');
    await approveRegistration('z2');

    expect(client.updateAclRule).toHaveBeenCalledTimes(2);
    expect(client.createAclUser).not.toHaveBeenCalled();
    expect(ledger.store.size).toBe(0);
  });

  it('get no PUT and are an error for an active zone whose role is bound to another database', async () => {
    const { reconciler, client } = await build({
      zones: ['z1', 'z2'],
      acls: {
        z1: { rule: oldRule('z1'), role: [{ subscriptionId: 3, databaseId: 4 }], user: true },
        z2: complete('z2'),
      },
      ledger: [ledgerRow('z1', 'active'), ledgerRow('z2', 'active')],
    });

    const result = await reconciler.reconcile();

    expect(result.errors).toEqual([{ zoneId: 'z1', message: expect.stringContaining('is bound to 3/4, not 1/2') }]);
    expect(client.updateAclRule).toHaveBeenCalledTimes(1);
    expect(result.ruleUpdatedZoneIds).toEqual(['z2']);
  });

  it('are still rewritten for active zones when no zone is pending', async () => {
    const { reconciler, client, rewritten } = await build({
      zones: ['z1', 'z2'],
      acls: { z1: complete('z1'), z2: complete('z2') },
      ledger: [ledgerRow('z1', 'active'), ledgerRow('z2', 'active')],
    });

    const result = await reconciler.reconcile();

    expect(rewritten()).toEqual(['z1', 'z2']);
    expect(result.ruleUpdatedZoneIds).toEqual(['z1', 'z2']);
    expect(client.createAclUser).not.toHaveBeenCalled();
  });

  it('list a zone whose rule was updated but whose user creation then failed, next to its error', async () => {
    const { reconciler, client } = await build({
      zones: ['z1'],
      acls: { z1: { rule: oldRule('z1'), role: bound } },
    });
    client.createAclUser.mockRejectedValue(new Error('user create failed'));

    const result = await reconciler.reconcile();

    expect(result.ruleUpdatedZoneIds).toEqual(['z1']);
    expect(result.errors).toEqual([{ zoneId: 'z1', message: expect.stringContaining('user create failed') }]);
  });

  it('are rewritten only for the zone of a single-zone run', async () => {
    const { reconciler, rewritten } = await build({
      zones: ['z1', 'z2', 'z3'],
      acls: { z1: complete('z1'), z2: complete('z2'), z3: complete('z3') },
      ledger: [ledgerRow('z1', 'active'), ledgerRow('z2', 'active')],
    });

    const result = await reconciler.reconcile({ zoneId: 'z2', actor: ACTOR });

    expect(rewritten()).toEqual(['z2']);
    expect(result.ruleUpdatedZoneIds).toEqual(['z2']);
    expect(result.drift).toEqual([{ zoneId: 'z2', kind: 'rule_outdated' }]);
  });

  it('get no PUT in plan mode, which still lists the zones it would have rewritten', async () => {
    const { reconciler, client, ledger } = await build({ ...mixed(), mode: 'plan' });

    const result = await reconciler.reconcile();

    expect(client.updateAclRule).not.toHaveBeenCalled();
    expect(client.createAclUser).not.toHaveBeenCalled();
    expect(ledger.upsertProvisioned).not.toHaveBeenCalled();
    expect(result.ruleUpdatedZoneIds).toEqual(['active', 'adopted', 'resumed']);
  });

  it('do not include a rule that holds the expected tokens in another order or with extra spaces', async () => {
    const { reconciler, client } = await build({
      zones: ['z1', 'z2'],
      acls: {
        z1: { rule: ' &z1:* ~z1:*   resetchannels +info -@dangerous  -@admin +@all', role: bound, user: true },
        z2: { rule: '~z2:* &z2:* resetchannels +@all -@admin -@dangerous +info', role: bound, user: true },
      },
      ledger: [ledgerRow('z1', 'active')],
    });

    const result = await reconciler.reconcile();

    expect(client.updateAclRule).not.toHaveBeenCalled();
    expect(result.ruleUpdatedZoneIds).toEqual([]);
    expect(result.adoptedZoneIds).toEqual(['z2']);
    expect(result.drift).toEqual([{ zoneId: 'z2', kind: 'user_without_ledger' }]);
  });

  it('record a failed rewrite as an error for that zone and continue with the others', async () => {
    const { reconciler, client, rewritten } = await build({
      zones: ['z1', 'z2', 'z3'],
      acls: { z1: complete('z1'), z2: complete('z2'), z3: complete('z3') },
      ledger: [ledgerRow('z1', 'active'), ledgerRow('z2', 'active')],
    });
    client.updateAclRule.mockRejectedValueOnce(new Error('RedisCloud task failed'));

    const result = await reconciler.reconcile();

    expect(rewritten()).toEqual(['z1', 'z2', 'z3']);
    expect(result.errors).toEqual([{ zoneId: 'z1', message: 'RedisCloud task failed' }]);
    expect(result.ruleUpdatedZoneIds).toEqual(['z2', 'z3']);
    expect(result.adoptedZoneIds).toEqual(['z3']);
  });

  it('stop before the second PUT when the run is cancelled between two zones, keeping the first in the partial result', async () => {
    const controller = new AbortController();
    const { reconciler, client, rewritten } = await build({
      zones: ['z1', 'z2'],
      acls: { z1: complete('z1'), z2: complete('z2') },
      ledger: [ledgerRow('z1', 'active'), ledgerRow('z2', 'active')],
    });
    client.updateAclRule.mockImplementationOnce(async () => {
      controller.abort(new Error('run cancelled'));
    });

    await expect(reconciler.reconcile({ signal: controller.signal })).rejects.toMatchObject({
      message: 'run cancelled',
      partial: { ruleUpdatedZoneIds: ['z1'] },
    });
    expect(rewritten()).toEqual(['z1']);
  });

  it('count toward the provision phase total once the ACLs are listed', async () => {
    const { reconciler } = await build(mixed());
    const progress: { done: number; total: number }[] = [];

    await reconciler.reconcile({
      onProgress: async ({ phase, done, total }) => {
        if (phase === 'provision') progress.push({ done, total });
      },
    });

    expect(progress).toEqual([
      { done: 0, total: 2 },
      { done: 1, total: 3 },
      { done: 2, total: 3 },
      { done: 3, total: 3 },
    ]);
  });
});
