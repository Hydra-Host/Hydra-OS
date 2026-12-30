// Pins every hub-visible Redis key the zone controller builds, and the zone-prefixed key it lands on, to
// the hub-wire-keys-v1 golden corpus; the hub-side twin is apps/api/src/common/redis/__test__/hub-wire-keys-golden.spec.ts.
import { describe, expect, it } from 'vitest';

import { loadCorpus } from '../../../__test__/load-corpus.js';
import { buildBullmqConfig } from '../../../bullmq/bullmq.config';
import { DNS_RECORDS_KEY } from '../../../dns/dns-records-reader';
import { buildLeaderConfig } from '../../../leader-election/leader-election.config';
import { solLogKey } from '../../../oob/sol/sol-log';
import { PlanManagerService } from '../../../saga-framework/plan-manager.service';
import { RedisClient } from '../redis-client/redis.client';
import type { RedisConfig } from '../redis-client/redis.config';
import * as keys from '../hub-wire-keys';

import { FakeCasRedis } from '../redis-client/__test__/fake-cas-redis';

interface BuilderVector {
  name: string;
  args: string[];
  key: string;
  wire: string;
}

interface NormalizerVector {
  name: 'normalizeMacForLookup' | 'normalizeDiscoveryMac';
  input: string;
  expected: string;
}

interface OutsideKeyVector {
  name: string;
  args?: string[];
  key: string;
  wire: string;
}

interface HubWireKeysCorpus {
  version: string;
  zone_id: string;
  builders: BuilderVector[];
  normalizers: NormalizerVector[];
  outside_keys: OutsideKeyVector[];
}

const corpus = loadCorpus<HubWireKeysCorpus>({
  name: 'hub-wire-keys-v1',
  sha256: 'f67db74681bd8ff76377c0903f69fddcf3b5a11dd60715cf2d26e19f85370613',
  minVectors: { builders: 35, normalizers: 4, outside_keys: 8 },
});

const ZONE = corpus.zone_id;

const BUILDERS: Readonly<Record<string, (...args: string[]) => string>> = {
  deviceRecord: (id) => keys.deviceRecord(id),
  deviceDeployToken: (id) => keys.deviceDeployToken(id),
  deviceSecret: (id, purpose, kind) => keys.deviceSecret(id, purpose, kind),
  netplanConfig: (id, phase) => keys.netplanConfig(id, phase),
  rescueSshPubKeys: (id) => keys.rescueSshPubKeys(id),
  deviceIpxeUrl: (id) => keys.deviceIpxeUrl(id),
  deviceLookup: (kind, value) => keys.deviceLookup(kind, value),
  devicePointers: (id) => keys.devicePointers(id),
  deviceTelemetryPattern: () => keys.deviceTelemetryPattern(),
  deviceHealth: (id) => keys.deviceHealth(id),
  deviceDiscoveryCollector: (id, field) => keys.deviceDiscoveryCollector(id, field),
  deviceDiscoveryPattern: (id) => keys.deviceDiscoveryPattern(id),
  discoveryPending: (mac) => keys.discoveryPending(mac),
  discoveryPendingPattern: () => keys.discoveryPendingPattern(),
  ipxeChainHit: (mac) => keys.ipxeChainHit(mac),
  ipxeChainHitPattern: () => keys.ipxeChainHitPattern(),
  ipxeGiveup: (mac) => keys.ipxeGiveup(mac),
  discoveryFetch: (mac) => keys.discoveryFetch(mac),
  discoveryIso: (id) => keys.discoveryIso(id),
  liveContact: (ip) => keys.liveContact(ip),
  liveSession: (mac) => keys.liveSession(mac),
  dhcpPxeDecision: (mac) => keys.dhcpPxeDecision(mac),
  dhcpPxeDecisionPattern: () => keys.dhcpPxeDecisionPattern(),
  dhcpLease: (ip) => keys.dhcpLease(ip),
  dhcpLeasePattern: () => keys.dhcpLeasePattern(),
  dhcpLeaseRevoke: (ip) => keys.dhcpLeaseRevoke(ip),
  dhcpLeaseRevokePattern: () => keys.dhcpLeaseRevokePattern(),
  vrrpConfigScanPattern: () => keys.vrrpConfigScanPattern(),
  dhcpConfigScanPattern: () => keys.dhcpConfigScanPattern(),
  dnsPrefixConfigScanPattern: () => keys.dnsPrefixConfigScanPattern(),
  dnsZoneConfigKey: () => keys.dnsZoneConfigKey(),
  dhcpZoneConfigKey: () => keys.dhcpZoneConfigKey(),
  jobLogs: (jobId) => keys.jobLogs(jobId),
  resultsWorkData: (refId) => keys.resultsWorkData(refId),
};

const NORMALIZERS: Readonly<Record<NormalizerVector['name'], (value: string) => string>> = {
  normalizeMacForLookup: keys.normalizeMacForLookup,
  normalizeDiscoveryMac: keys.normalizeDiscoveryMac,
};

function zonedClient(): { client: RedisClient; backend: FakeCasRedis } {
  const backend = new FakeCasRedis();
  const config: RedisConfig = {
    url: 'redis://localhost:6379/0',
    host: 'localhost',
    port: 6379,
    username: '',
    password: '',
    db: 0,
    tls: false,
    tlsCaCert: '',
    prefix: ZONE,
    socketTimeout: 5,
    socketConnectTimeout: 5,
    retryOnError: true,
    maxConnections: 50,
    scanCount: 100,
    encryptionKey: 'wmjZhYLXlEQTYtwCVFNg1Q4k+5yQEQHLa87eDmf0Tmo=',
    ttls: {
      deviceNetplan: 120,
      bmcCipher: 2_592_000,
      deviceSshIp: 300,
      resolvedIp: 3600,
      deviceInitrd: 600,
      zctrlInterfaces: 300,
      syncVersion: 2_592_000,
    },
  };
  return { client: new RedisClient(config, async () => backend), backend };
}

function outsideKey(vector: OutsideKeyVector): string {
  const bullmq = buildBullmqConfig({ BROKKR_ZONE_ID: ZONE });
  switch (vector.name) {
    case 'dnsRecordsKey':
      return DNS_RECORDS_KEY;
    case 'bridgeInstance':
      return `${buildLeaderConfig({ BRIDGE_HOSTNAME: vector.args?.[0] }).registryKeyPrefix}${vector.args?.[0]}`;
    case 'lifecycleQueue':
      return bullmq.bullmqQueueName;
    case 'collectionQueue':
      return bullmq.collectionQueueName;
    case 'resultsQueue':
      return bullmq.resultsQueueName;
    case 'resultsQueueShared':
      return buildBullmqConfig({}).resultsQueueName;
    case 'solLogs':
      return solLogKey(vector.args?.[0] ?? '');
    default:
      throw new Error(`no zone controller source for outside key ${vector.name}`);
  }
}

describe('hub-wire-keys-v1 golden corpus', () => {
  it('covers every builder the spec maps', () => {
    expect(new Set(corpus.builders.map((v) => v.name))).toEqual(new Set(Object.keys(BUILDERS)));
  });

  it.each(corpus.builders.map((v) => [`${v.name}(${v.args.join(', ')})`, v] as const))(
    '%s builds the golden key',
    (_label, vector) => {
      const build = BUILDERS[vector.name];
      expect(build).toBeDefined();
      expect(build?.(...vector.args)).toBe(vector.key);
      expect(`${ZONE}:${vector.key}`).toBe(vector.wire);
    },
  );

  it.each(corpus.normalizers.map((v) => [`${v.name}(${v.input})`, v] as const))(
    '%s normalizes to the golden form',
    (_label, vector) => {
      expect(NORMALIZERS[vector.name](vector.input)).toBe(vector.expected);
    },
  );

  it('lands every non-pattern key on its golden wire key under the zone prefix', async () => {
    const { client, backend } = zonedClient();
    const concrete = corpus.builders.filter((v) => !v.key.includes('*'));
    for (const vector of concrete) {
      await client.set(vector.key, vector.name);
    }
    for (const vector of concrete) {
      expect(await backend.get(vector.wire)).toBe(vector.name);
    }
  });

  it.each(corpus.outside_keys.filter((v) => v.name !== 'sagaPlan').map((v) => [v.name, v] as const))(
    '%s, built outside redis-keys.ts, matches the golden key',
    (_label, vector) => {
      expect(outsideKey(vector)).toBe(vector.key);
    },
  );

  it('places the lifecycle, collection and results queues under the zone prefix', () => {
    const bullmq = buildBullmqConfig({ BROKKR_ZONE_ID: ZONE });
    const wire = new Map(corpus.outside_keys.map((v) => [v.name, v.wire]));
    expect(`${bullmq.bullmqPrefix}:${bullmq.bullmqQueueName}`).toBe(wire.get('lifecycleQueue'));
    expect(`${bullmq.bullmqPrefix}:${bullmq.collectionQueueName}`).toBe(wire.get('collectionQueue'));
    expect(`${bullmq.resultsQueuePrefix}:${bullmq.resultsQueueName}`).toBe(wire.get('resultsQueue'));
  });

  it('places the results queue under the shared prefix when no zone id is set', () => {
    const shared = buildBullmqConfig({});
    const wire = corpus.outside_keys.find((v) => v.name === 'resultsQueueShared')?.wire;
    expect(`${shared.resultsQueuePrefix}:${shared.resultsQueueName}`).toBe(wire);
  });

  it('reads a saga plan from the golden plan key', async () => {
    const vector = corpus.outside_keys.find((v) => v.name === 'sagaPlan');
    const planId = vector?.args?.[0] ?? '';
    const reads: string[] = [];
    const redis = {
      get: async (key: string) => {
        reads.push(key);
        return null;
      },
      set: async () => 'OK',
      setIfUnchanged: async () => true,
      scan: async () => [],
    };
    const bullmq = buildBullmqConfig({ BROKKR_ZONE_ID: ZONE });
    const manager = new PlanManagerService(
      { redisKeyPrefix: bullmq.redisKeyPrefix, defaultJobTtlSeconds: bullmq.defaultJobTtlSeconds },
      redis,
      { info: () => undefined, warn: () => undefined, error: () => undefined },
    );
    await manager.getPlan(planId);
    expect(reads).toEqual([vector?.key]);
    expect(`${ZONE}:${vector?.key}`).toBe(vector?.wire);
  });
});
