import type { PluginDb, PluginRedisClient } from '@hydrahost/plugin-sdk';
import { onTestFinished, vi } from 'vitest';
import { z } from 'zod';

import type { NetbirdZoneAccessConfig } from '../../schemas';
import { ZctrlSetupKeyRepository } from '../bridge-setup-key.repository';
import { ZctrlSetupKeyService } from '../bridge-setup-key.service';
import { GrantRepository } from '../grant.repository';
import { HydraOsStateReader } from '../hydraos-state.reader';
import { JitGrantService } from '../jit-grant.service';
import { NetbirdApiClient } from '../netbird-api.client';
import { LedgerRepository } from '../netbird-ledger.repository';
import { NetbirdLocks } from '../netbird-locks';
import { TopologyReconcilerService } from '../netbird-topology-reconciler.service';
import { NetworkResourceRepository } from '../network-resource.repository';
import { ReconcileAllRunner } from '../reconcile-all.runner';
import { ReconcileCron } from '../reconcile.cron';

export const PLANNING: NetbirdZoneAccessConfig = {
  apiBaseUrl: 'https://netbird.example.com',
  apiToken: 'token',
  sharedGroupBridges: 'Brokkr Bridges',
  sharedGroupSupport: 'Support Agents',
  mode: 'plan',
  adminOrganizationId: '',
  routerMasquerade: true,
};

export const ACTIVE_ZONE_ID = '11111111-1111-4111-8111-111111111111';
export const DELETED_ZONE_ID = '44444444-4444-4444-8444-444444444444';
export const ACTIVE_ZCTRL_ID = '55555555-5555-4555-8555-555555555555';

const ZONES = [
  { id: ACTIVE_ZONE_ID, name: 'zone-a', uuidSuffix: 'a1b2c3', networkType: 'FLAT', deletedAt: null, approvalState: 'APPROVED' },
  {
    id: DELETED_ZONE_ID,
    name: 'zone-d',
    uuidSuffix: 'd4d4d4',
    networkType: 'FLAT',
    deletedAt: '2026-11-01T00:00:00.000Z',
    approvalState: 'APPROVED',
  },
];

const LEDGER_ROWS: Array<[string, string, string]> = [
  [ACTIVE_ZONE_ID, 'zoneGroup', 'g-zone'],
  [ACTIVE_ZONE_ID, 'network', 'net-1'],
  [ACTIVE_ZONE_ID, 'bridgeSetupKey', 'sk-live'],
  [DELETED_ZONE_ID, 'zoneGroup', 'g-del'],
  [DELETED_ZONE_ID, 'network', 'net-del'],
  [DELETED_ZONE_ID, 'router', 'router-del'],
  [DELETED_ZONE_ID, 'policySupport', 'pol-del'],
  [DELETED_ZONE_ID, 'bridgeSetupKey', 'sk-del'],
];

const LEDGER = LEDGER_ROWS.map(([zoneId, kind, externalId], index) => ({
  id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
  zoneId,
  kind,
  externalId,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
}));

const ZCTRL_KEYS = [
  { zoneId: ACTIVE_ZONE_ID, bridgeId: ACTIVE_ZCTRL_ID, externalId: 'sk-bridge-live' },
  { zoneId: DELETED_ZONE_ID, bridgeId: ACTIVE_ZCTRL_ID, externalId: 'sk-bridge-del' },
];

const GRANT = {
  id: '66666666-6666-4666-8666-666666666666',
  zoneId: ACTIVE_ZONE_ID,
  requestedBy: 'user-2',
  requestedByEmail: 'ops@example.com',
  groupId: 'grp-jit',
  policyId: 'pol-jit',
  setupKeyId: 'sk-jit',
  createdAt: '2026-11-01T00:00:00.000Z',
  expiresAt: '2026-11-02T00:00:00.000Z',
  revokedAt: null,
};

const GROUPS = [
  { id: 'grp-bridges', name: 'Brokkr Bridges', peers: [], resources: [] },
  { id: 'grp-support', name: 'Support Agents', peers: [], resources: [] },
  { id: 'g-zone', name: 'Brokkr Zone (a1b2c3) - zone-a', peers: [], resources: [] },
  { id: 'g-del', name: 'Brokkr Zone (d4d4d4) - zone-d', peers: [], resources: [] },
];

function netbirdRead(url: string): unknown {
  if (url === '/api/groups') return GROUPS;
  if (url === '/api/networks') return [{ id: 'net-1', name: 'Brokkr Zone (a1b2c3) - zone-a' }];
  if (url === '/api/policies') return [];
  if (url === '/api/peers') return [{ id: 'peer-a', hostname: 'bridge-a', ip: '100.64.0.5' }];
  if (/^\/api\/networks\/[^/]+\/(routers|resources)$/.test(url)) return [];
  const groupId = /^\/api\/groups\/([^/]+)$/.exec(url)?.[1];
  const group = GROUPS.find((candidate) => candidate.id === groupId);
  if (group !== undefined) return group;
  throw new Error(`no NetBird fixture for GET ${url}`);
}

function includesValue(list: unknown, value: string): boolean {
  return Array.isArray(list) && list.includes(value);
}

function zoneRows(query: string, values: unknown[]): unknown[] {
  if (query.includes('= ANY($1')) return ZONES.filter((zone) => includesValue(values[0], zone.id));
  if (query.includes('id = $1 AND "deletedAt" IS NULL')) {
    return ZONES.filter(
      (zone) => zone.id === values[0] && zone.deletedAt === null && zone.approvalState === 'APPROVED',
    );
  }
  if (query.includes('id = $1')) return ZONES.filter((zone) => zone.id === values[0]);
  if (query.includes('WHERE "deletedAt" IS NULL')) {
    return ZONES.filter((zone) => zone.deletedAt === null && zone.approvalState === 'APPROVED');
  }
  throw new Error(`no Zone fixture for ${query}`);
}

function ledgerRows(query: string, values: unknown[]): unknown[] {
  if (query.includes('SELECT DISTINCT zone_id')) {
    const zoneIds = LEDGER.filter((row) => includesValue(values[0], row.kind)).map((row) => row.zoneId);
    return [...new Set(zoneIds)].sort().map((zoneId) => ({ zoneId }));
  }
  if (query.includes('WHERE kind = $1')) return LEDGER.filter((row) => row.kind === values[0]);
  if (query.includes('AND kind = $2')) {
    return LEDGER.filter((row) => row.zoneId === values[0] && row.kind === values[1]);
  }
  return LEDGER.filter((row) => row.zoneId === values[0]);
}

function zctrlKeyRows(query: string, values: unknown[]): unknown[] {
  if (query.includes('SELECT DISTINCT zone_id')) {
    return [...new Set(ZCTRL_KEYS.map((row) => row.zoneId))].sort().map((zoneId) => ({ zoneId }));
  }
  return ZCTRL_KEYS.filter((row) => row.zoneId === values[0]);
}

function dbRead(query: string, values: unknown[]): unknown[] {
  if (query.includes('"BridgeHeartbeat"')) return [{ instanceId: 'bridge-a', netbirdIp: '100.64.0.5', inMaintenance: false }];
  if (query.includes("pr.slug = 'common'")) return [];
  if (query.includes('occupant')) return [{ cidr: '10.0.0.0/24', label: 'BMC Management' }];
  if (query.includes('"Zone"')) return zoneRows(query, values);
  if (query.includes('bridge_setup_keys')) return zctrlKeyRows(query, values);
  if (query.includes('external_id_ledger')) return ledgerRows(query, values);
  if (query.includes('network_resources')) return [];
  if (query.includes('plugin_netbird_zone_access.grants')) return [GRANT];
  throw new Error(`no fixture for ${query}`);
}

export function memoryRedis(): PluginRedisClient {
  const store = new Map<string, string>();
  return {
    get: async (key) => store.get(key) ?? null,
    set: async (key, value) => {
      store.set(key, value);
    },
    setIfAbsent: async (key, value) => {
      if (store.has(key)) return false;
      store.set(key, value);
      return true;
    },
    del: async (key) => {
      store.delete(key);
    },
    extendIfValue: async (key, value) => store.get(key) === value,
    deleteIfValue: async (key, value) => {
      if (store.get(key) !== value) return false;
      store.delete(key);
      return true;
    },
    expire: async (key) => store.has(key),
  };
}

export function planModeHarness(config: NetbirdZoneAccessConfig = PLANNING) {
  const netbirdReads: string[] = [];
  const netbirdWrites: string[] = [];
  const dbWrites: string[] = [];

  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const target = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? 'GET';
    const url = `${target.pathname}${target.search}`;
    if (method !== 'GET') {
      netbirdWrites.push(`${method} ${url}`);
      throw new Error(`NetBird ${method} ${url} reached the network`);
    }
    netbirdReads.push(url);
    return Response.json(netbirdRead(url));
  });
  onTestFinished(() => fetchSpy.mockRestore());

  const db: PluginDb = {
    $queryRawUnsafe: async <T>(query: string, ...values: unknown[]): Promise<T> => {
      if (/\b(INSERT|UPDATE|DELETE)\b/.test(query)) {
        dbWrites.push(query);
        throw new Error('a write reached the database');
      }
      return z.custom<T>((rows) => Array.isArray(rows)).parse(dbRead(query, values));
    },
    $executeRawUnsafe: async (query: string) => {
      dbWrites.push(query);
      throw new Error('a write reached the database');
    },
  };

  const netbird = new NetbirdApiClient(config);
  const state = new HydraOsStateReader(db);
  const ledger = new LedgerRepository(db);
  const keys = new ZctrlSetupKeyRepository(db);
  const jitGrant = new JitGrantService(netbird, new GrantRepository(db), ledger, state, config);
  const redis = memoryRedis();
  const reconciler = new TopologyReconcilerService(
    netbird,
    state,
    ledger,
    new NetworkResourceRepository(db),
    config,
    jitGrant,
    keys,
    new NetbirdLocks(redis),
  );
  const zctrlSetupKeys = new ZctrlSetupKeyService(netbird, ledger, keys, state, config);
  const runner = new ReconcileAllRunner(reconciler, redis);
  const cron = new ReconcileCron(runner, jitGrant, redis);

  return { netbirdReads, netbirdWrites, dbWrites, state, reconciler, jitGrant, zctrlSetupKeys, runner, cron };
}
