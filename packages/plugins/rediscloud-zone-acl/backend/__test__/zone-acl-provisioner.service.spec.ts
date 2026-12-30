import { randomBytes } from 'node:crypto';

import {
  getPluginConfigToken,
  PLUGIN_REQUEST_CONTEXT,
  PLUGIN_SEALED_SECRETS,
  PLUGIN_ZONE_REDIS_CREDENTIAL_RECORD,
  type PluginZoneRedisCredential,
} from '@hydrahost/plugin-sdk';
import { createTestRequestContext } from '@hydrahost/plugin-sdk/testing';
import { Logger, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { unwrapSecret, wrapSecret } from '../crypto';
import { RedisCloudApiClient, RedisCloudDatabaseNotActiveError } from '../rediscloud-api-client';
import { ZoneAclLedgerRepository } from '../zone-acl-ledger.repository';
import { ZoneAclProvisionerService } from '../zone-acl-provisioner.service';

vi.mock('../credentials', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../credentials')>();
  return {
    ...actual,
    generateSpokePassword: () => 'PLAINTEXT_PASSWORD',
    generateEncryptionKey: () => 'PLAINTEXT_ENC_KEY',
  };
});

const KEK_HEX = randomBytes(32).toString('hex');

const config = {
  apiKey: 'key',
  apiSecret: 'secret',
  apiBaseUrl: 'https://api.redislabs.com/v1',
  subscriptionName: 'sub',
  databaseName: 'db',
  kek: KEK_HEX,
  mode: 'apply' as const,
};

const target = { subscriptionId: 1, databaseId: 2, planType: 'fixed' as const, publicEndpoint: undefined, tls: false };
const boundToTarget = [{ subscriptionId: 1, databaseId: 2 }];
const CURRENT_RULE = '+@all -@admin -@dangerous +info resetchannels ~z1:* &z1:*';

function callOrder(fn: { mock: { invocationCallOrder: number[] } }): number {
  const order = fn.mock.invocationCallOrder[0];
  if (order === undefined) throw new Error('expected the mock to have been called');
  return order;
}

function makeClient() {
  return {
    resolveSubscription: vi.fn().mockResolvedValue({ id: 1, planType: 'fixed' }),
    resolveDatabase: vi.fn().mockResolvedValue({ databaseId: 2, publicEndpoint: undefined, tls: false }),
    listAclUsers: vi.fn().mockResolvedValue([]),
    listAclRoles: vi.fn().mockResolvedValue([]),
    listAclRules: vi.fn().mockResolvedValue([]),
    createAclRule: vi.fn().mockResolvedValue(10),
    updateAclRule: vi.fn().mockResolvedValue(undefined),
    createAclRole: vi.fn().mockResolvedValue(20),
    createAclUser: vi.fn().mockResolvedValue(30),
    updateAclUser: vi.fn().mockResolvedValue(undefined),
    deleteAclUser: vi.fn().mockResolvedValue(undefined),
    deleteAclRole: vi.fn().mockResolvedValue(undefined),
    deleteAclRule: vi.fn().mockResolvedValue(undefined),
  };
}

function makeLedger() {
  return {
    findByZoneId: vi.fn().mockResolvedValue(null),
    listAll: vi.fn().mockResolvedValue([]),
    upsertPending: vi.fn().mockResolvedValue(true),
    upsertProvisioned: vi.fn().mockResolvedValue(undefined),
    markTornDown: vi.fn().mockResolvedValue(undefined),
    markFailed: vi.fn().mockResolvedValue(undefined),
  };
}

function makeCtx() {
  return createTestRequestContext({
    userId: 'op-1',
    email: 'operator@example.com',
    firstName: 'Op',
    lastName: 'Erator',
    role: 'Owner',
    isInstanceOperator: true,
  });
}

function makeSecrets() {
  return {
    writeZoneSecret: vi.fn().mockResolvedValue({
      created: true,
      version: {
        version: 1,
        purpose: 'REDISCLOUD_ZONE_ACL',
        kind: 'USER',
        createdAt: '',
        createdBy: '',
        invalidatedAt: null,
      },
    }),
  };
}

interface StoredRow {
  zoneId: string;
  userId: string | null;
  roleId: string | null;
  ruleId: string | null;
  wrappedPassword: string | null;
  wrappedEncKey: string | null;
  state: 'pending' | 'active' | 'torn_down' | 'failed';
}

function makeStatefulLedger() {
  const rows = new Map<string, StoredRow>();
  return {
    rows,
    findByZoneId: vi.fn(async (zoneId: string) => rows.get(zoneId) ?? null),
    listAll: vi.fn(async () => [...rows.values()]),
    upsertPending: vi.fn(
      async (input: {
        zoneId: string;
        roleId: string;
        ruleId: string;
        wrappedPassword: string;
        wrappedEncKey: string;
      }) => {
        const current = rows.get(input.zoneId);
        if (current !== undefined && current.state !== 'torn_down' && current.state !== 'failed') return false;
        rows.set(input.zoneId, { ...input, userId: null, state: 'pending' });
        return true;
      },
    ),
    upsertProvisioned: vi.fn(
      async (input: {
        zoneId: string;
        userId: string;
        roleId: string;
        ruleId: string;
        wrappedPassword: string | null;
        wrappedEncKey: string | null;
      }) => {
        rows.set(input.zoneId, { ...input, state: 'active' });
      },
    ),
    markTornDown: vi.fn(async (zoneId: string) => {
      rows.set(zoneId, {
        zoneId,
        userId: null,
        roleId: null,
        ruleId: null,
        wrappedPassword: null,
        wrappedEncKey: null,
        state: 'torn_down',
      });
    }),
  };
}

async function makeService(
  client: ReturnType<typeof makeClient>,
  ledger: object,
  ctx: ReturnType<typeof makeCtx> = makeCtx(),
  secrets: ReturnType<typeof makeSecrets> = makeSecrets(),
  settings: object = config,
  record?: object,
) {
  const moduleRef = await Test.createTestingModule({
    providers: [
      ...(record === undefined ? [] : [{ provide: PLUGIN_ZONE_REDIS_CREDENTIAL_RECORD, useValue: record }]),
      ZoneAclProvisionerService,
      { provide: RedisCloudApiClient, useValue: client },
      { provide: ZoneAclLedgerRepository, useValue: ledger },
      { provide: getPluginConfigToken('rediscloud-zone-acl'), useValue: settings },
      { provide: PLUGIN_REQUEST_CONTEXT, useValue: ctx },
      { provide: PLUGIN_SEALED_SECRETS, useValue: secrets },
    ],
  }).compile();
  return moduleRef.get(ZoneAclProvisionerService);
}

const activeRow = {
  zoneId: 'z1',
  userId: '30',
  roleId: '20',
  ruleId: '10',
  wrappedPassword: 'w',
  wrappedEncKey: 'w',
  state: 'active' as const,
};

function pendingRow(): StoredRow {
  return {
    zoneId: 'z1',
    userId: null,
    roleId: '20',
    ruleId: '10',
    wrappedPassword: wrapSecret(KEK_HEX, 'z1', 'password', 'STORED_PASSWORD'),
    wrappedEncKey: wrapSecret(KEK_HEX, 'z1', 'encKey', 'STORED_ENC_KEY'),
    state: 'pending',
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ZoneAclProvisionerService.provisionZone', () => {
  it('is a no-op when an active ledger row exists', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue(activeRow);
    const service = await makeService(client, ledger);

    await expect(service.provisionZone('z1')).resolves.toBe('unchanged');

    expect(client.resolveSubscription).not.toHaveBeenCalled();
    expect(client.createAclRule).not.toHaveBeenCalled();
    expect(ledger.upsertProvisioned).not.toHaveBeenCalled();
  });

  it('resolves the target itself and creates rule, role, user in order when nothing exists', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    const service = await makeService(client, ledger);

    await expect(service.provisionZone('z1')).resolves.toBe('created');

    expect(client.resolveSubscription).toHaveBeenCalledExactlyOnceWith('sub');
    expect(client.resolveDatabase).toHaveBeenCalledExactlyOnceWith({ id: 1, planType: 'fixed' }, 'db');

    const ruleOrder = callOrder(client.createAclRule);
    const roleOrder = callOrder(client.createAclRole);
    const userOrder = callOrder(client.createAclUser);
    expect(ruleOrder).toBeLessThan(roleOrder);
    expect(roleOrder).toBeLessThan(userOrder);

    expect(client.createAclRule).toHaveBeenCalledWith('brokkr-spoke-z1', expect.stringContaining('~z1:*'));
    expect(client.createAclRole).toHaveBeenCalledWith('brokkr-spoke-z1', 'brokkr-spoke-z1', target, undefined);
    expect(client.createAclUser).toHaveBeenCalledWith(
      'brokkr-spoke-z1',
      'brokkr-spoke-z1',
      'PLAINTEXT_PASSWORD',
      target,
      undefined,
    );

    expect(ledger.upsertProvisioned).toHaveBeenCalledTimes(1);
    const upsertArg = ledger.upsertProvisioned.mock.calls[0]?.[0];
    expect(upsertArg).toMatchObject({ zoneId: 'z1', userId: '30', roleId: '20', ruleId: '10' });
    expect(unwrapSecret(KEK_HEX, 'z1', 'password', upsertArg.wrappedPassword)).toBe('PLAINTEXT_PASSWORD');
    expect(unwrapSecret(KEK_HEX, 'z1', 'encKey', upsertArg.wrappedEncKey)).toBe('PLAINTEXT_ENC_KEY');
    expect(upsertArg.wrappedPassword).not.toContain('PLAINTEXT_PASSWORD');
    expect(upsertArg.wrappedEncKey).not.toContain('PLAINTEXT_ENC_KEY');
  });

  it('records the wrapped credential as pending before it creates the user, then finalizes it', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    const service = await makeService(client, ledger);

    await service.provisionZone('z1');

    expect(ledger.upsertPending).toHaveBeenCalledTimes(1);
    const pendingArg = ledger.upsertPending.mock.calls[0]?.[0];
    if (!pendingArg) throw new Error('expected upsertPending to receive the pending row');
    expect(pendingArg).toMatchObject({ zoneId: 'z1', roleId: '20', ruleId: '10' });
    expect(unwrapSecret(KEK_HEX, 'z1', 'password', pendingArg.wrappedPassword)).toBe('PLAINTEXT_PASSWORD');
    expect(unwrapSecret(KEK_HEX, 'z1', 'encKey', pendingArg.wrappedEncKey)).toBe('PLAINTEXT_ENC_KEY');
    expect(callOrder(ledger.upsertPending)).toBeLessThan(callOrder(client.createAclUser));
    expect(callOrder(client.createAclUser)).toBeLessThan(callOrder(ledger.upsertProvisioned));
    expect(ledger.upsertProvisioned.mock.calls[0]?.[0]).toMatchObject({
      wrappedPassword: pendingArg.wrappedPassword,
      wrappedEncKey: pendingArg.wrappedEncKey,
    });
  });

  it('creates no user when the pending credential is not recorded', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    ledger.upsertPending.mockResolvedValue(false);
    const service = await makeService(client, ledger);

    await expect(service.provisionZone('z1')).rejects.toThrow(
      'the ledger row for zone z1 changed while its ACL was being provisioned',
    );

    expect(client.createAclUser).not.toHaveBeenCalled();
    expect(ledger.upsertProvisioned).not.toHaveBeenCalled();
  });

  it('creates no user when the pending write fails', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    ledger.upsertPending.mockRejectedValue(new Error('db down'));
    const service = await makeService(client, ledger);

    await expect(service.provisionZone('z1')).rejects.toThrow('db down');

    expect(client.createAclUser).not.toHaveBeenCalled();
  });

  it('passes the signal through to the gated role and user creates', async () => {
    const client = makeClient();
    const service = await makeService(client, makeLedger());
    const controller = new AbortController();

    await service.provisionZone('z1', {}, controller.signal);

    expect(client.createAclRole).toHaveBeenCalledWith('brokkr-spoke-z1', 'brokkr-spoke-z1', target, controller.signal);
    expect(client.createAclUser).toHaveBeenCalledWith(
      'brokkr-spoke-z1',
      'brokkr-spoke-z1',
      'PLAINTEXT_PASSWORD',
      target,
      controller.signal,
    );
  });

  it('re-provisions when a torn-down ledger row exists', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue({
      ...activeRow,
      state: 'torn_down',
      userId: null,
      roleId: null,
      ruleId: null,
      wrappedPassword: null,
      wrappedEncKey: null,
    });
    const service = await makeService(client, ledger);

    await expect(service.provisionZone('z1')).resolves.toBe('created');

    expect(ledger.upsertProvisioned.mock.calls[0]?.[0]).toMatchObject({ zoneId: 'z1', userId: '30' });
  });

  it('resumes a partial ACL by reusing an existing rule and creating only the role and user', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    const service = await makeService(client, ledger);

    await expect(service.provisionZone('z1', { ruleId: 11, ruleAcl: CURRENT_RULE })).resolves.toBe('created');

    expect(client.createAclRule).not.toHaveBeenCalled();
    expect(client.createAclRole).toHaveBeenCalledTimes(1);
    expect(client.createAclUser).toHaveBeenCalledTimes(1);
    expect(ledger.upsertProvisioned.mock.calls[0]?.[0]).toMatchObject({ roleId: '20', ruleId: '11', userId: '30' });
  });

  it('resumes a partial ACL that only lacks its user, reusing the existing rule and role', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    const service = await makeService(client, ledger);

    await expect(service.provisionZone('z1', { ruleId: 11, ruleAcl: CURRENT_RULE, roleId: 21, roleDatabases: boundToTarget })).resolves.toBe(
      'created',
    );

    expect(client.createAclRule).not.toHaveBeenCalled();
    expect(client.createAclRole).not.toHaveBeenCalled();
    expect(client.createAclUser).toHaveBeenCalledTimes(1);
    expect(ledger.upsertProvisioned.mock.calls[0]?.[0]).toMatchObject({ roleId: '21', ruleId: '11', userId: '30' });
  });

  it('adopts a complete existing ACL without rotating credentials and creates nothing', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    const service = await makeService(client, ledger);

    await expect(
      service.provisionZone('z1', { userId: 30, roleId: 20, ruleId: 10, ruleAcl: CURRENT_RULE, roleDatabases: boundToTarget }),
    ).resolves.toBe('adopted');

    expect(ledger.upsertProvisioned).toHaveBeenCalledWith({
      zoneId: 'z1',
      userId: '30',
      roleId: '20',
      ruleId: '10',
      wrappedPassword: null,
      wrappedEncKey: null,
    });
    expect(client.createAclRule).not.toHaveBeenCalled();
    expect(client.createAclRole).not.toHaveBeenCalled();
    expect(client.createAclUser).not.toHaveBeenCalled();
  });

  it('refuses a role bound to another database and makes no changes', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    const service = await makeService(client, ledger);

    await expect(
      service.provisionZone('z1', {
        userId: 30,
        roleId: 20,
        ruleId: 10, ruleAcl: CURRENT_RULE,
        roleDatabases: [{ subscriptionId: 3, databaseId: 4 }],
      }),
    ).rejects.toThrow('RedisCloud ACL role brokkr-spoke-z1 is bound to 3/4, not 1/2');

    expect(ledger.upsertProvisioned).not.toHaveBeenCalled();
    expect(client.createAclUser).not.toHaveBeenCalled();
  });

  it('refuses a role bound to no database at all', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    const service = await makeService(client, ledger);

    await expect(
      service.provisionZone('z1', { userId: 30, roleId: 20, ruleId: 10, ruleAcl: CURRENT_RULE, roleDatabases: [] }),
    ).rejects.toThrow('RedisCloud ACL role brokkr-spoke-z1 is bound to no database, not 1/2');
  });

  it('refuses a user without its role or rule and leaves RedisCloud untouched', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    const service = await makeService(client, ledger);

    await expect(service.provisionZone('z1', { userId: 30, ruleId: 10, ruleAcl: CURRENT_RULE })).rejects.toThrow(
      'RedisCloud has user 30 for zone z1 without its role (-) or rule (10)',
    );

    expect(ledger.upsertProvisioned).not.toHaveBeenCalled();
    expect(client.createAclRole).not.toHaveBeenCalled();
    expect(client.deleteAclUser).not.toHaveBeenCalled();
  });

  it('leaves the created rule and role and the pending credential in place when createAclUser fails', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    client.createAclUser.mockRejectedValue(new Error('duplicate user name'));
    const service = await makeService(client, ledger);

    await expect(service.provisionZone('z1')).rejects.toThrow('duplicate user name');

    expect(client.deleteAclUser).not.toHaveBeenCalled();
    expect(client.deleteAclRole).not.toHaveBeenCalled();
    expect(client.deleteAclRule).not.toHaveBeenCalled();
    expect(ledger.upsertPending).toHaveBeenCalledTimes(1);
    expect(ledger.upsertProvisioned).not.toHaveBeenCalled();
  });

  it('does not delete anything when createAclRule fails', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    client.createAclRule.mockRejectedValue(new Error('rule boom'));
    const service = await makeService(client, ledger);

    await expect(service.provisionZone('z1')).rejects.toThrow('rule boom');

    expect(client.deleteAclUser).not.toHaveBeenCalled();
    expect(client.deleteAclRole).not.toHaveBeenCalled();
    expect(client.deleteAclRule).not.toHaveBeenCalled();
  });

  it('does not delete anything when createAclRole fails', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    client.createAclRole.mockRejectedValue(new Error('role boom'));
    const service = await makeService(client, ledger);

    await expect(service.provisionZone('z1')).rejects.toThrow('role boom');

    expect(client.deleteAclUser).not.toHaveBeenCalled();
    expect(client.deleteAclRole).not.toHaveBeenCalled();
    expect(client.deleteAclRule).not.toHaveBeenCalled();
    expect(ledger.upsertProvisioned).not.toHaveBeenCalled();
  });

  it('keeps the created user and its pending credential when the finalize write fails', async () => {
    const client = makeClient();
    const ledger = makeStatefulLedger();
    ledger.upsertProvisioned.mockRejectedValueOnce(new Error('db down'));
    const service = await makeService(client, ledger);

    await expect(service.provisionZone('z1')).rejects.toThrow('db down');

    expect(client.deleteAclUser).not.toHaveBeenCalled();
    expect(ledger.rows.get('z1')?.state).toBe('pending');
  });

  it('resumes after a crash that followed createAclUser, resetting the user to the recorded password', async () => {
    const client = makeClient();
    const ledger = makeStatefulLedger();
    ledger.upsertProvisioned.mockRejectedValueOnce(new Error('process killed'));
    const service = await makeService(client, ledger);

    await expect(service.provisionZone('z1')).rejects.toThrow('process killed');
    const stored = ledger.rows.get('z1');
    expect(stored?.state).toBe('pending');

    await expect(
      service.provisionZone('z1', { userId: 30, roleId: 20, ruleId: 10, ruleAcl: CURRENT_RULE, roleDatabases: boundToTarget }),
    ).resolves.toBe('created');

    expect(client.createAclUser).toHaveBeenCalledTimes(1);
    expect(client.updateAclUser).toHaveBeenCalledExactlyOnceWith(
      30,
      'brokkr-spoke-z1',
      'PLAINTEXT_PASSWORD',
      target,
      undefined,
    );
    const finalRow = ledger.rows.get('z1');
    expect(finalRow).toMatchObject({ state: 'active', userId: '30', roleId: '20', ruleId: '10' });
    expect(finalRow?.wrappedPassword).toBe(stored?.wrappedPassword);
    expect(finalRow?.wrappedEncKey).toBe(stored?.wrappedEncKey);
  });

  it('rethrows a database-not-active timeout unwrapped, without the "Failed to provision" prefix', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    client.createAclRole.mockRejectedValue(new RedisCloudDatabaseNotActiveError(2, 180));
    const service = await makeService(client, ledger);

    await expect(service.provisionZone('z1')).rejects.toBeInstanceOf(RedisCloudDatabaseNotActiveError);
    expect(client.deleteAclRule).not.toHaveBeenCalled();
  });

  it('resets an existing user of a pending row to the stored password, then finalizes it', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    const row = pendingRow();
    ledger.findByZoneId.mockResolvedValue(row);
    const service = await makeService(client, ledger);

    await expect(
      service.provisionZone('z1', { userId: 31, roleId: 20, ruleId: 10, ruleAcl: CURRENT_RULE, roleDatabases: boundToTarget }),
    ).resolves.toBe('created');

    expect(client.updateAclUser).toHaveBeenCalledExactlyOnceWith(
      31,
      'brokkr-spoke-z1',
      'STORED_PASSWORD',
      target,
      undefined,
    );
    expect(client.createAclRule).not.toHaveBeenCalled();
    expect(client.createAclRole).not.toHaveBeenCalled();
    expect(client.createAclUser).not.toHaveBeenCalled();
    expect(ledger.upsertPending).not.toHaveBeenCalled();
    expect(callOrder(client.updateAclUser)).toBeLessThan(callOrder(ledger.upsertProvisioned));
    expect(ledger.upsertProvisioned).toHaveBeenCalledExactlyOnceWith({
      zoneId: 'z1',
      userId: '31',
      roleId: '20',
      ruleId: '10',
      wrappedPassword: row.wrappedPassword,
      wrappedEncKey: row.wrappedEncKey,
    });
  });

  it('creates the missing user of a pending row with the stored password', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    const row = pendingRow();
    ledger.findByZoneId.mockResolvedValue(row);
    const service = await makeService(client, ledger);

    await expect(service.provisionZone('z1', { roleId: 20, ruleId: 10, ruleAcl: CURRENT_RULE, roleDatabases: boundToTarget })).resolves.toBe(
      'created',
    );

    expect(client.createAclUser).toHaveBeenCalledExactlyOnceWith(
      'brokkr-spoke-z1',
      'brokkr-spoke-z1',
      'STORED_PASSWORD',
      target,
      undefined,
    );
    expect(client.updateAclUser).not.toHaveBeenCalled();
    expect(ledger.upsertPending).not.toHaveBeenCalled();
    expect(ledger.upsertProvisioned).toHaveBeenCalledExactlyOnceWith({
      zoneId: 'z1',
      userId: '30',
      roleId: '20',
      ruleId: '10',
      wrappedPassword: row.wrappedPassword,
      wrappedEncKey: row.wrappedEncKey,
    });
  });

  it('recreates a missing rule and role of a pending row before it creates the user', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue(pendingRow());
    const service = await makeService(client, ledger);

    await expect(service.provisionZone('z1')).resolves.toBe('created');

    expect(client.createAclRule).toHaveBeenCalledTimes(1);
    expect(client.createAclRole).toHaveBeenCalledTimes(1);
    expect(client.createAclUser).toHaveBeenCalledWith(
      'brokkr-spoke-z1',
      'brokkr-spoke-z1',
      'STORED_PASSWORD',
      target,
      undefined,
    );
  });

  it('refuses a pending row without a stored credential and changes nothing', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue({ ...pendingRow(), wrappedPassword: null });
    const service = await makeService(client, ledger);

    await expect(
      service.provisionZone('z1', { userId: 30, roleId: 20, ruleId: 10, ruleAcl: CURRENT_RULE, roleDatabases: boundToTarget }),
    ).rejects.toThrow('pending ledger row for zone z1 has no stored credential');

    expect(client.updateAclUser).not.toHaveBeenCalled();
    expect(client.createAclUser).not.toHaveBeenCalled();
    expect(ledger.upsertProvisioned).not.toHaveBeenCalled();
  });

  it('finishes a failed row that kept its credential, keeping the wrapped columns and ending active', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    const row = { ...pendingRow(), userId: '31', state: 'failed' as const };
    ledger.findByZoneId.mockResolvedValue(row);
    const service = await makeService(client, ledger);

    await expect(
      service.provisionZone('z1', { userId: 31, roleId: 20, ruleId: 10, ruleAcl: CURRENT_RULE, roleDatabases: boundToTarget }),
    ).resolves.toBe('created');

    expect(client.updateAclUser).toHaveBeenCalledExactlyOnceWith(
      31,
      'brokkr-spoke-z1',
      'STORED_PASSWORD',
      target,
      undefined,
    );
    expect(ledger.upsertPending).not.toHaveBeenCalled();
    expect(ledger.upsertProvisioned).toHaveBeenCalledExactlyOnceWith({
      zoneId: 'z1',
      userId: '31',
      roleId: '20',
      ruleId: '10',
      wrappedPassword: row.wrappedPassword,
      wrappedEncKey: row.wrappedEncKey,
    });
  });

  it('creates a failed row with no user and no credential through a fresh pending write', async () => {
    const client = makeClient();
    const ledger = makeStatefulLedger();
    ledger.rows.set('z1', {
      zoneId: 'z1',
      userId: null,
      roleId: null,
      ruleId: null,
      wrappedPassword: null,
      wrappedEncKey: null,
      state: 'failed',
    });
    const service = await makeService(client, ledger);

    await expect(service.provisionZone('z1')).resolves.toBe('created');

    expect(ledger.upsertPending).toHaveBeenCalledTimes(1);
    expect(client.createAclUser).toHaveBeenCalledTimes(1);
    expect(ledger.rows.get('z1')?.state).toBe('active');
  });

  it('never logs the stored credential when it finishes a pending row', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue(pendingRow());
    const service = await makeService(client, ledger);
    const spy = vi.spyOn(service['logger'], 'log');

    await service.provisionZone('z1', { userId: 31, roleId: 20, ruleId: 10, ruleAcl: CURRENT_RULE, roleDatabases: boundToTarget });

    expect(spy).toHaveBeenCalledTimes(1);
    const logged = spy.mock.calls[0];
    if (!logged) throw new Error('expected one logged call');
    for (const arg of logged) {
      expect(String(arg)).not.toContain('STORED_PASSWORD');
      expect(String(arg)).not.toContain('STORED_ENC_KEY');
      expect(String(arg)).not.toContain(KEK_HEX);
    }
  });

  it('never passes a plaintext secret to a logger call', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    const service = await makeService(client, ledger);
    const spy = vi.spyOn(service['logger'], 'log');

    await service.provisionZone('z1');

    for (const call of spy.mock.calls) {
      for (const arg of call) {
        expect(String(arg)).not.toContain('PLAINTEXT_PASSWORD');
        expect(String(arg)).not.toContain('PLAINTEXT_ENC_KEY');
        expect(String(arg)).not.toContain(KEK_HEX);
      }
    }
  });
});

describe('ZoneAclProvisionerService.listExistingZoneAcls', () => {
  it('groups spoke users, roles, and rules by zone id and ignores non-spoke names', async () => {
    const client = makeClient();
    client.listAclUsers.mockResolvedValue([
      { id: 30, name: 'brokkr-spoke-z1' },
      { id: 31, name: 'brokkr-spoke-z2' },
      { id: 99, name: 'grafana-hydraos-prod' },
    ]);
    client.listAclRoles.mockResolvedValue([
      {
        id: 20,
        name: 'brokkr-spoke-z1',
        redisRules: [{ databases: [{ subscriptionId: 7, databaseId: 8 }] }],
      },
    ]);
    client.listAclRules.mockResolvedValue([
      { id: 10, name: 'brokkr-spoke-z1', acl: '+@all -@admin -@dangerous +keys +info ~z1:* ~results:*' },
      { id: 98, name: 'kent-testing', acl: '~*' },
    ]);
    const service = await makeService(client, makeLedger());

    const existing = await service.listExistingZoneAcls();

    expect(Object.fromEntries(existing)).toEqual({
      z1: {
        userId: 30,
        roleId: 20,
        ruleId: 10,
        ruleAcl: '+@all -@admin -@dangerous +keys +info ~z1:* ~results:*',
        roleDatabases: [{ subscriptionId: 7, databaseId: 8 }],
      },
      z2: { userId: 31 },
    });
  });

  it('fetches users, roles, and rules in parallel', async () => {
    const client = makeClient();
    const service = await makeService(client, makeLedger());

    await service.listExistingZoneAcls();

    expect(client.listAclUsers).toHaveBeenCalledOnce();
    expect(client.listAclRoles).toHaveBeenCalledOnce();
    expect(client.listAclRules).toHaveBeenCalledOnce();
  });

  it('merges a partial match across resource types for the same zone', async () => {
    const client = makeClient();
    client.listAclRules.mockResolvedValue([{ id: 11, name: 'brokkr-spoke-z3', acl: '+@all ~z3:*' }]);
    const service = await makeService(client, makeLedger());

    const existing = await service.listExistingZoneAcls();

    expect(Object.fromEntries(existing)).toEqual({ z3: { ruleId: 11, ruleAcl: '+@all ~z3:*' } });
  });
});

describe('ZoneAclProvisionerService.resolveTarget', () => {
  it('resolves the subscription by name, then the database within it on that plan type', async () => {
    const client = makeClient();
    const service = await makeService(client, makeLedger());

    await expect(service.resolveTarget()).resolves.toEqual({
      subscriptionId: 1,
      databaseId: 2,
      planType: 'fixed',
      publicEndpoint: undefined,
      tls: false,
    });

    expect(client.resolveSubscription).toHaveBeenCalledExactlyOnceWith('sub');
    expect(client.resolveDatabase).toHaveBeenCalledExactlyOnceWith({ id: 1, planType: 'fixed' }, 'db');
  });

  it('caches the resolved target for ten minutes instead of re-resolving', async () => {
    vi.useFakeTimers();
    try {
      const client = makeClient();
      const service = await makeService(client, makeLedger());

      await service.resolveTarget();
      await service.resolveTarget();
      expect(client.resolveSubscription).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(10 * 60 * 1000 - 1);
      await service.resolveTarget();
      expect(client.resolveSubscription).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(1);
      await service.resolveTarget();
      expect(client.resolveSubscription).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not cache a failed target resolution', async () => {
    const client = makeClient();
    client.resolveSubscription.mockRejectedValueOnce(new Error('RedisCloud is unreachable'));
    const service = await makeService(client, makeLedger());

    await expect(service.provisionZone('z1')).rejects.toThrow('RedisCloud is unreachable');
    await expect(service.provisionZone('z1')).resolves.toBe('created');
    expect(client.resolveSubscription).toHaveBeenCalledTimes(2);
  });
});

describe('ZoneAclProvisionerService.deactivateZone', () => {
  it('deletes user, role, and rule then marks torn down', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue(activeRow);
    const service = await makeService(client, ledger);

    await service.deactivateZone('z1');

    const deleteTarget = { subscriptionId: 1, databaseId: 2, planType: 'fixed', publicEndpoint: undefined, tls: false };
    expect(client.deleteAclUser).toHaveBeenCalledWith(30, deleteTarget, undefined);
    expect(client.deleteAclRole).toHaveBeenCalledWith(20, deleteTarget, undefined);
    expect(client.deleteAclRule).toHaveBeenCalledWith(10);
    expect(ledger.markTornDown).toHaveBeenCalledWith('z1');

    const userOrder = callOrder(client.deleteAclUser);
    const roleOrder = callOrder(client.deleteAclRole);
    const ruleOrder = callOrder(client.deleteAclRule);
    expect(userOrder).toBeLessThan(roleOrder);
    expect(roleOrder).toBeLessThan(ruleOrder);
  });

  it('marks the row failed and rethrows when a RedisCloud delete fails', async () => {
    const client = makeClient();
    client.deleteAclUser.mockRejectedValue(new Error('rediscloud unreachable'));
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue(activeRow);
    const service = await makeService(client, ledger);

    await expect(service.deactivateZone('z1')).rejects.toThrow('rediscloud unreachable');

    expect(ledger.markFailed).toHaveBeenCalledExactlyOnceWith('z1');
    expect(ledger.markTornDown).not.toHaveBeenCalled();
  });

  it('retries a failed row with the ids it kept', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue({ ...activeRow, state: 'failed' });
    const service = await makeService(client, ledger);

    await service.deactivateZone('z1');

    expect(client.deleteAclUser).toHaveBeenCalledWith(30, expect.anything(), undefined);
    expect(ledger.markTornDown).toHaveBeenCalledWith('z1');
    expect(ledger.markFailed).not.toHaveBeenCalled();
  });

  it('retries a failed row that never kept ids by deleting the user RedisCloud lists for the zone', async () => {
    const client = makeClient();
    client.listAclUsers.mockResolvedValue([{ id: 30, name: 'brokkr-spoke-z1' }]);
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue({ ...pendingRow(), state: 'failed' });
    const service = await makeService(client, ledger);

    await service.deactivateZone('z1');

    expect(client.deleteAclUser).toHaveBeenCalledWith(30, target, undefined);
    expect(ledger.markTornDown).toHaveBeenCalledWith('z1');
    expect(callOrder(client.deleteAclUser)).toBeLessThan(callOrder(ledger.markTornDown));
  });

  it('is a no-op when the ledger row is absent or already torn down', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue(null);
    const service = await makeService(client, ledger);

    await service.deactivateZone('z1');

    expect(client.deleteAclUser).not.toHaveBeenCalled();
    expect(client.resolveSubscription).not.toHaveBeenCalled();
    expect(ledger.markTornDown).not.toHaveBeenCalled();
  });

  it('tears down a pending row by deleting the ACLs RedisCloud lists for the zone', async () => {
    const client = makeClient();
    client.listAclUsers.mockResolvedValue([{ id: 31, name: 'brokkr-spoke-z1' }]);
    client.listAclRoles.mockResolvedValue([{ id: 21, name: 'brokkr-spoke-z1', redisRules: [] }]);
    client.listAclRules.mockResolvedValue([{ id: 11, name: 'brokkr-spoke-z1', acl: '~z1:*' }]);
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue(pendingRow());
    const service = await makeService(client, ledger);

    await service.deactivateZone('z1');

    expect(client.deleteAclUser).toHaveBeenCalledWith(31, target, undefined);
    expect(client.deleteAclRole).toHaveBeenCalledWith(21, target, undefined);
    expect(client.deleteAclRule).toHaveBeenCalledWith(11);
    expect(ledger.markTornDown).toHaveBeenCalledWith('z1');
  });

  it('marks a pending row torn down without RedisCloud deletes when nothing is listed for the zone', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue(pendingRow());
    const service = await makeService(client, ledger);

    await service.deactivateZone('z1');

    expect(client.listAclUsers).toHaveBeenCalledOnce();
    expect(client.resolveSubscription).not.toHaveBeenCalled();
    expect(client.deleteAclUser).not.toHaveBeenCalled();
    expect(client.deleteAclRole).not.toHaveBeenCalled();
    expect(client.deleteAclRule).not.toHaveBeenCalled();
    expect(ledger.markTornDown).toHaveBeenCalledWith('z1');
  });

  it('resolves the target only when a user or role actually needs deleting', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue({ ...activeRow, userId: null, roleId: null });
    const service = await makeService(client, ledger);

    await service.deactivateZone('z1');

    expect(client.resolveSubscription).not.toHaveBeenCalled();
    expect(client.deleteAclUser).not.toHaveBeenCalled();
    expect(client.deleteAclRole).not.toHaveBeenCalled();
    expect(client.deleteAclRule).toHaveBeenCalledWith(10);
    expect(ledger.markTornDown).toHaveBeenCalledWith('z1');
  });
});

describe('ZoneAclProvisionerService.fetchCredential', () => {
  it('unwraps the stored password and encryption key for an active zone', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue({
      ...activeRow,
      wrappedPassword: wrapSecret(KEK_HEX, 'z1', 'password', 'PLAINTEXT_PASSWORD'),
      wrappedEncKey: wrapSecret(KEK_HEX, 'z1', 'encKey', 'PLAINTEXT_ENC_KEY'),
    });
    const service = await makeService(client, ledger);

    await expect(service.fetchCredential('z1')).resolves.toEqual({
      zoneId: 'z1',
      userName: 'brokkr-spoke-z1',
      password: 'PLAINTEXT_PASSWORD',
      encryptionKey: 'PLAINTEXT_ENC_KEY',
    });
  });

  it('audits the disclosure with the actor identity and zone but never the plaintext secret', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue({
      ...activeRow,
      wrappedPassword: wrapSecret(KEK_HEX, 'z1', 'password', 'PLAINTEXT_PASSWORD'),
      wrappedEncKey: wrapSecret(KEK_HEX, 'z1', 'encKey', 'PLAINTEXT_ENC_KEY'),
    });
    const service = await makeService(client, ledger, makeCtx());
    const spy = vi.spyOn(service['logger'], 'log');

    await service.fetchCredential('z1');

    expect(spy).toHaveBeenCalledTimes(1);
    const line = String(spy.mock.calls[0]?.[0]);
    expect(line).toContain('z1');
    expect(line).toContain('op-1');
    expect(line).toContain('operator@example.com');
    expect(line).toContain('session');
    expect(line).not.toContain('PLAINTEXT_PASSWORD');
    expect(line).not.toContain('PLAINTEXT_ENC_KEY');
    expect(line).not.toContain(KEK_HEX);
  });

  it('throws NotFound when no ledger row exists', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue(null);
    const service = await makeService(client, ledger);
    const spy = vi.spyOn(service['logger'], 'log');

    await expect(service.fetchCredential('z1')).rejects.toThrow('No active RedisCloud ACL credential for zone z1');
    expect(spy).not.toHaveBeenCalled();
  });

  it('throws NotFound without disclosing anything while the zone is pending', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue(pendingRow());
    const service = await makeService(client, ledger);
    const spy = vi.spyOn(service['logger'], 'log');

    const read = service.fetchCredential('z1');
    await expect(read).rejects.toBeInstanceOf(NotFoundException);
    await expect(read).rejects.toThrow('The RedisCloud ACL credential for zone z1 is not ready');
    expect(spy).not.toHaveBeenCalled();
  });

  it('throws NotFound when the zone is torn down', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue({
      ...activeRow,
      state: 'torn_down',
      wrappedPassword: null,
      wrappedEncKey: null,
    });
    const service = await makeService(client, ledger);

    await expect(service.fetchCredential('z1')).rejects.toThrow('No active RedisCloud ACL credential for zone z1');
  });
});

describe('ZoneAclProvisionerService.ensureZoneSecret', () => {
  const actor = { userId: 'op-1', email: 'operator@example.com' };

  function activeRowWith(password: string, encKey: string) {
    return {
      ...activeRow,
      wrappedPassword: wrapSecret(KEK_HEX, 'z1', 'password', password),
      wrappedEncKey: wrapSecret(KEK_HEX, 'z1', 'encKey', encKey),
    };
  }

  it('writes the credential as a REDISCLOUD_ZONE_ACL zone secret, get-or-create', async () => {
    const client = makeClient();
    client.resolveDatabase.mockResolvedValue({ databaseId: 2, publicEndpoint: 'db.example.com:6380', tls: true });
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue(activeRowWith('SPOKE_PASSWORD', 'ENC_KEY'));
    const secrets = makeSecrets();
    const service = await makeService(client, ledger, makeCtx(), secrets);

    await expect(service.ensureZoneSecret('z1', actor)).resolves.toBe('written');

    expect(secrets.writeZoneSecret).toHaveBeenCalledExactlyOnceWith({
      zoneId: 'z1',
      purpose: 'REDISCLOUD_ZONE_ACL',
      kind: 'USER',
      secret: {
        redis_url: 'rediss://brokkr-spoke-z1:SPOKE_PASSWORD@db.example.com:6380',
        prefix: 'z1',
        encryption_key: 'ENC_KEY',
      },
      ifAbsent: true,
      actor,
    });
  });

  it('returns unchanged without re-writing when the secret already exists', async () => {
    const client = makeClient();
    client.resolveDatabase.mockResolvedValue({ databaseId: 2, publicEndpoint: 'db.example.com:6380', tls: true });
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue(activeRowWith('SPOKE_PASSWORD', 'ENC_KEY'));
    const secrets = makeSecrets();
    secrets.writeZoneSecret.mockResolvedValue({
      created: false,
      version: {
        version: 1,
        purpose: 'REDISCLOUD_ZONE_ACL',
        kind: 'USER',
        createdAt: '',
        createdBy: '',
        invalidatedAt: null,
      },
    });
    const service = await makeService(client, ledger, makeCtx(), secrets);

    await expect(service.ensureZoneSecret('z1', actor)).resolves.toBe('unchanged');
  });

  it('returns no_credential without calling writeZoneSecret when the zone has no active credential', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue(null);
    const secrets = makeSecrets();
    const service = await makeService(client, ledger, makeCtx(), secrets);

    await expect(service.ensureZoneSecret('z1', actor)).resolves.toBe('no_credential');
    expect(secrets.writeZoneSecret).not.toHaveBeenCalled();
  });

  it('returns no_credential for an adopted zone, which never has a known password', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    // adoptZone records the row with both wrapped fields null (rediscloud already had the user).
    ledger.findByZoneId.mockResolvedValue({ ...activeRow, wrappedPassword: null, wrappedEncKey: null });
    const secrets = makeSecrets();
    const service = await makeService(client, ledger, makeCtx(), secrets);

    await expect(service.ensureZoneSecret('z1', actor)).resolves.toBe('no_credential');
    expect(secrets.writeZoneSecret).not.toHaveBeenCalled();
  });

  it('throws when the database has no public endpoint to build a redis_url from', async () => {
    const client = makeClient();
    client.resolveDatabase.mockResolvedValue({ databaseId: 2, publicEndpoint: undefined, tls: false });
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue(activeRowWith('SPOKE_PASSWORD', 'ENC_KEY'));
    const secrets = makeSecrets();
    const service = await makeService(client, ledger, makeCtx(), secrets);

    await expect(service.ensureZoneSecret('z1', actor)).rejects.toThrow('reports no public endpoint');
    expect(secrets.writeZoneSecret).not.toHaveBeenCalled();
  });
});

describe('ZoneAclProvisionerService in plan mode', () => {
  const planConfig = { ...config, mode: 'plan' as const };
  const actor = { userId: 'op-1', email: 'operator@example.com' };

  function expectNoWrites(
    client: ReturnType<typeof makeClient>,
    ledger: ReturnType<typeof makeLedger>,
    secrets: ReturnType<typeof makeSecrets>,
  ) {
    const writes = Object.entries(client).filter(([name]) => /^(create|update|delete)/.test(name));
    expect(writes.length).toBeGreaterThan(0);
    for (const [, write] of writes) expect(write).not.toHaveBeenCalled();
    expect(ledger.upsertPending).not.toHaveBeenCalled();
    expect(ledger.upsertProvisioned).not.toHaveBeenCalled();
    expect(ledger.markTornDown).not.toHaveBeenCalled();
    expect(ledger.markFailed).not.toHaveBeenCalled();
    expect(secrets.writeZoneSecret).not.toHaveBeenCalled();
  }

  it('reports a zone with nothing in RedisCloud as created and writes nothing', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    const secrets = makeSecrets();
    const service = await makeService(client, ledger, makeCtx(), secrets, planConfig);

    await expect(service.provisionZone('z1')).resolves.toBe('created');

    expectNoWrites(client, ledger, secrets);
  });

  it('reports a live ACL as adopted and records nothing in the ledger', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    const secrets = makeSecrets();
    const service = await makeService(client, ledger, makeCtx(), secrets, planConfig);

    await expect(
      service.provisionZone('z1', { userId: 30, roleId: 20, ruleId: 10, ruleAcl: CURRENT_RULE, roleDatabases: boundToTarget }),
    ).resolves.toBe('adopted');

    expectNoWrites(client, ledger, secrets);
  });

  it('still fails an adoption that the apply run would refuse', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    const service = await makeService(client, ledger, makeCtx(), makeSecrets(), planConfig);

    await expect(service.provisionZone('z1', { userId: 30, roleDatabases: boundToTarget, roleId: 20 })).rejects.toThrow(
      'without its role',
    );
  });

  it('still fails a pending row that has no stored credential, as the apply run does', async () => {
    const client = makeClient();
    const ledger = makeStatefulLedger();
    ledger.rows.set('z1', { ...pendingRow(), wrappedPassword: null, wrappedEncKey: null });
    const service = await makeService(client, ledger as never, makeCtx(), makeSecrets(), planConfig);

    await expect(service.provisionZone('z1')).rejects.toThrow('has no stored credential');
  });

  it('reports a pending row as finished and writes nothing', async () => {
    const client = makeClient();
    const ledger = makeStatefulLedger();
    ledger.rows.set('z1', pendingRow());
    const secrets = makeSecrets();
    const service = await makeService(client, ledger as never, makeCtx(), secrets, planConfig);

    await expect(service.provisionZone('z1')).resolves.toBe('created');

    expect(client.createAclUser).not.toHaveBeenCalled();
    expect(client.updateAclUser).not.toHaveBeenCalled();
    expect(ledger.upsertProvisioned).not.toHaveBeenCalled();
  });

  it('plans the teardown of an active row without deleting or marking it', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue(activeRow);
    const secrets = makeSecrets();
    const service = await makeService(client, ledger, makeCtx(), secrets, planConfig);

    await service.deactivateZone('z1');

    expectNoWrites(client, ledger, secrets);
  });

  it('plans the teardown of a row whose delete would fail without marking it failed', async () => {
    const client = makeClient();
    client.listAclUsers.mockRejectedValue(new Error('rediscloud unreachable'));
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue(pendingRow());
    const secrets = makeSecrets();
    const service = await makeService(client, ledger, makeCtx(), secrets, planConfig);

    await expect(service.deactivateZone('z1')).rejects.toThrow('rediscloud unreachable');

    expectNoWrites(client, ledger, secrets);
  });

  it('plans the zone secret of an active row without writing it', async () => {
    const client = makeClient();
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue({
      ...activeRow,
      wrappedPassword: wrapSecret(KEK_HEX, 'z1', 'password', 'SPOKE_PASSWORD'),
      wrappedEncKey: wrapSecret(KEK_HEX, 'z1', 'encKey', 'ENC_KEY'),
    });
    const secrets = makeSecrets();
    const service = await makeService(client, ledger, makeCtx(), secrets, planConfig);

    await expect(service.ensureZoneSecret('z1', actor)).resolves.toBe('planned');

    expectNoWrites(client, ledger, secrets);
  });
});

describe('ZoneAclProvisionerService with the host zone Redis credential record', () => {
  const recordedTarget = { ...target, publicEndpoint: 'redis.test:6380', tls: true };

  function makeRecordedClient() {
    const client = makeClient();
    client.resolveDatabase.mockResolvedValue({ databaseId: 2, publicEndpoint: 'redis.test:6380', tls: true });
    return client;
  }

  function makeRecord(
    initial: PluginZoneRedisCredential | null = null,
    outcome?: 'stored' | 'exists' | 'no_record' | 'not_configured',
  ) {
    let stored = initial;
    return {
      get stored() {
        return stored;
      },
      read: vi.fn(async () => stored),
      writeIfEmpty: vi.fn(async (_zoneId: string, credential: PluginZoneRedisCredential) => {
        if (outcome === 'no_record' || outcome === 'not_configured') return outcome;
        if (stored !== null || outcome === 'exists') return 'exists' as const;
        stored = credential;
        return 'stored' as const;
      }),
    };
  }

  const recorded: PluginZoneRedisCredential = {
    redisUrl: 'rediss://brokkr-spoke-z1:RECORDED_PASSWORD@redis.test:6380',
    redisPrefix: 'z1',
    redisEncryptionKey: 'RECORDED_ENC_KEY',
  };

  it('persists the credential in the record before it creates the user', async () => {
    const client = makeRecordedClient();
    const ledger = makeLedger();
    const record = makeRecord();
    const service = await makeService(client, ledger, makeCtx(), makeSecrets(), config, record);

    await expect(service.provisionZone('z1')).resolves.toBe('created');

    expect(record.writeIfEmpty).toHaveBeenCalledExactlyOnceWith('z1', {
      redisUrl: 'rediss://brokkr-spoke-z1:PLAINTEXT_PASSWORD@redis.test:6380',
      redisPrefix: 'z1',
      redisEncryptionKey: 'PLAINTEXT_ENC_KEY',
    });
    expect(callOrder(record.writeIfEmpty)).toBeLessThan(callOrder(client.createAclUser));
    expect(client.createAclUser).toHaveBeenCalledWith(
      'brokkr-spoke-z1',
      'brokkr-spoke-z1',
      'PLAINTEXT_PASSWORD',
      recordedTarget,
      undefined,
    );
  });

  it('creates no user and writes no ledger row when the record write fails', async () => {
    const client = makeRecordedClient();
    const ledger = makeLedger();
    const record = makeRecord();
    record.writeIfEmpty.mockRejectedValue(new Error('database unavailable'));
    const service = await makeService(client, ledger, makeCtx(), makeSecrets(), config, record);

    await expect(service.provisionZone('z1')).rejects.toThrow('database unavailable');

    expect(client.createAclUser).not.toHaveBeenCalled();
    expect(ledger.upsertPending).not.toHaveBeenCalled();
  });

  it('uses the credential the record already holds instead of minting a new one', async () => {
    const client = makeRecordedClient();
    const ledger = makeLedger();
    const record = makeRecord(recorded);
    const service = await makeService(client, ledger, makeCtx(), makeSecrets(), config, record);

    await service.provisionZone('z1');

    expect(record.writeIfEmpty).not.toHaveBeenCalled();
    expect(client.createAclUser).toHaveBeenCalledWith(
      'brokkr-spoke-z1',
      'brokkr-spoke-z1',
      'RECORDED_PASSWORD',
      recordedTarget,
      undefined,
    );
    const pending = ledger.upsertPending.mock.calls[0]?.[0];
    if (!pending) throw new Error('expected upsertPending to receive the pending row');
    expect(unwrapSecret(KEK_HEX, 'z1', 'password', pending.wrappedPassword)).toBe('RECORDED_PASSWORD');
    expect(unwrapSecret(KEK_HEX, 'z1', 'encKey', pending.wrappedEncKey)).toBe('RECORDED_ENC_KEY');
  });

  it('uses the winner when a second writer stored a credential first', async () => {
    const client = makeRecordedClient();
    const record = makeRecord(null, 'exists');
    record.read.mockResolvedValueOnce(null).mockResolvedValueOnce(recorded);
    const service = await makeService(client, makeLedger(), makeCtx(), makeSecrets(), config, record);

    await service.provisionZone('z1');

    expect(client.createAclUser).toHaveBeenCalledWith(
      'brokkr-spoke-z1',
      'brokkr-spoke-z1',
      'RECORDED_PASSWORD',
      recordedTarget,
      undefined,
    );
  });

  it('keeps the ledger-only credential for a zone with no live record', async () => {
    const client = makeRecordedClient();
    const ledger = makeLedger();
    const record = makeRecord(null, 'no_record');
    const service = await makeService(client, ledger, makeCtx(), makeSecrets(), config, record);

    await expect(service.provisionZone('z1')).resolves.toBe('created');

    expect(client.createAclUser).toHaveBeenCalledWith(
      'brokkr-spoke-z1',
      'brokkr-spoke-z1',
      'PLAINTEXT_PASSWORD',
      recordedTarget,
      undefined,
    );
    expect(ledger.upsertPending).toHaveBeenCalledTimes(1);
  });

  it("keeps today's ledger-only behaviour and warns when the host record is not configured", async () => {
    const client = makeRecordedClient();
    const ledger = makeLedger();
    const record = makeRecord(null, 'not_configured');
    const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const service = await makeService(client, ledger, makeCtx(), makeSecrets(), config, record);

    await expect(service.provisionZone('z1')).resolves.toBe('created');

    expect(client.createAclUser).toHaveBeenCalledWith(
      'brokkr-spoke-z1',
      'brokkr-spoke-z1',
      'PLAINTEXT_PASSWORD',
      recordedTarget,
      undefined,
    );
    expect(ledger.upsertPending).toHaveBeenCalledTimes(1);
    expect(ledger.upsertProvisioned).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('not configured on the host'));
  });

  it('resumes a pending row from the record, not from the ledger copy', async () => {
    const client = makeRecordedClient();
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue(pendingRow());
    const record = makeRecord(recorded);
    const service = await makeService(client, ledger, makeCtx(), makeSecrets(), config, record);

    await expect(
      service.provisionZone('z1', { userId: 31, roleId: 20, ruleId: 10, ruleAcl: CURRENT_RULE, roleDatabases: boundToTarget }),
    ).resolves.toBe('created');

    expect(client.updateAclUser).toHaveBeenCalledExactlyOnceWith(
      31,
      'brokkr-spoke-z1',
      'RECORDED_PASSWORD',
      recordedTarget,
      undefined,
    );
    const finalized = ledger.upsertProvisioned.mock.calls[0]?.[0];
    if (!finalized) throw new Error('expected upsertProvisioned to receive the finalized row');
    expect(unwrapSecret(KEK_HEX, 'z1', 'password', finalized.wrappedPassword)).toBe('RECORDED_PASSWORD');
    expect(unwrapSecret(KEK_HEX, 'z1', 'encKey', finalized.wrappedEncKey)).toBe('RECORDED_ENC_KEY');
  });

  it('resumes a pending row whose ledger copy is gone when the record holds the credential', async () => {
    const client = makeRecordedClient();
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue({ ...pendingRow(), wrappedPassword: null, wrappedEncKey: null });
    const service = await makeService(client, ledger, makeCtx(), makeSecrets(), config, makeRecord(recorded));

    await service.provisionZone('z1', { roleId: 20, ruleId: 10, ruleAcl: CURRENT_RULE, roleDatabases: boundToTarget });

    expect(client.createAclUser).toHaveBeenCalledWith(
      'brokkr-spoke-z1',
      'brokkr-spoke-z1',
      'RECORDED_PASSWORD',
      recordedTarget,
      undefined,
    );
  });

  it('falls back to the ledger copy when the record holds no credential', async () => {
    const client = makeRecordedClient();
    const ledger = makeLedger();
    ledger.findByZoneId.mockResolvedValue(pendingRow());
    const service = await makeService(client, ledger, makeCtx(), makeSecrets(), config, makeRecord());

    await service.provisionZone('z1', { userId: 31, roleId: 20, ruleId: 10, ruleAcl: CURRENT_RULE, roleDatabases: boundToTarget });

    expect(client.updateAclUser).toHaveBeenCalledWith(
      31,
      'brokkr-spoke-z1',
      'STORED_PASSWORD',
      recordedTarget,
      undefined,
    );
  });

  it('writes nothing to the record in plan mode', async () => {
    const record = makeRecord();
    const service = await makeService(
      makeRecordedClient(),
      makeLedger(),
      makeCtx(),
      makeSecrets(),
      { ...config, mode: 'plan' },
      record,
    );

    await service.provisionZone('z1');

    expect(record.writeIfEmpty).not.toHaveBeenCalled();
  });

  it('never logs the record credential', async () => {
    const record = makeRecord(recorded);
    const service = await makeService(makeRecordedClient(), makeLedger(), makeCtx(), makeSecrets(), config, record);
    const spy = vi.spyOn(service['logger'], 'log');

    await service.provisionZone('z1');

    for (const call of spy.mock.calls) {
      for (const arg of call) {
        expect(String(arg)).not.toContain('RECORDED_PASSWORD');
        expect(String(arg)).not.toContain('RECORDED_ENC_KEY');
      }
    }
  });
});
