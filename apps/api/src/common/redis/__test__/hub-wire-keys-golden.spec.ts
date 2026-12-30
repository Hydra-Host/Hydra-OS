// Pins the hub's builders for every hub-visible Redis key to the zone controller's hub-wire-keys-v1 golden corpus;
// its twin is apps/zctrl/src/common/redis/__test__/hub-wire-keys-golden.spec.ts.
import { deviceRedisKeys } from '@repo/device-domain';
import { jobRedisKeys } from '@repo/lifecycle';
import {
  COLLECTION_QUEUE_NAME,
  LIFECYCLE_QUEUE_NAME,
  RESULTS_PREFIX,
  RESULTS_QUEUE_NAME,
  resultsWorkDataKey,
} from 'src/zctrl/constants/queue.constants';
import { deviceDiscoveryCollectorKey } from 'src/zctrl/types/discovery.types';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  deployToken,
  deviceLookup,
  devicePointers,
  deviceRecord,
  deviceSecret,
  deviceTelemetry,
  DHCP_ZONE_CONFIG_KEY,
  dhcpConfig,
  DNS_CONFIG_KEY,
  DNS_RECORDS_KEY,
  dnsPrefixConfig,
  ipxeUrl,
  netplanConfig,
  REDIS_KEYS,
  rescueSshKeys,
  vrrpConfig,
} from '../redis-keys';
import { loadZctrlWireVectors } from './zctrl-wire-vectors';

const KeyVectorSchema = z.object({
  name: z.string(),
  args: z.array(z.string()).optional(),
  key: z.string(),
  wire: z.string(),
});

const CorpusSchema = z.object({
  version: z.literal('hub-wire-keys-v1'),
  zone_id: z.string(),
  builders: z.array(KeyVectorSchema),
  outside_keys: z.array(KeyVectorSchema),
});

const corpus = loadZctrlWireVectors(
  'hub-wire-keys-v1',
  'f67db74681bd8ff76377c0903f69fddcf3b5a11dd60715cf2d26e19f85370613', // gitleaks:allow
  CorpusSchema,
);

const Z = corpus.zone_id;

const HUB_BUILDERS: Readonly<Record<string, (args: string[]) => string>> = {
  deviceRecord: ([id = '']) => `${Z}:${deviceRecord(id)}`,
  deviceDeployToken: ([id = '']) => `${Z}:${deployToken(id)}`,
  deviceSecret: ([id = '', purpose = '', kind = '']) => `${Z}:${deviceSecret(id, purpose, kind)}`,
  netplanConfig: ([id = '', phase = '']) => `${Z}:${netplanConfig(id, phase === 'deploy' ? 'deploy' : 'live')}`,
  rescueSshPubKeys: ([id = '']) => `${Z}:${rescueSshKeys(id)}`,
  deviceIpxeUrl: ([id = '']) => `${Z}:${ipxeUrl(id)}`,
  deviceLookup: ([, value = '']) => `${Z}:${deviceLookup('mac', value)}`,
  devicePointers: ([id = '']) => `${Z}:${devicePointers(id)}`,
  deviceTelemetryPattern: () => `${Z}:${deviceTelemetry('*')}`,
  deviceHealth: ([id = '']) => deviceRedisKeys.deviceHealthSnapshot(Z, id),
  deviceDiscoveryCollector: ([id = '', field = '']) => deviceDiscoveryCollectorKey(Z, id, field),
  deviceDiscoveryPattern: ([id = '']) => deviceDiscoveryCollectorKey(Z, id, '*'),
  discoveryPending: ([mac = '']) => deviceRedisKeys.discoveryPendingFor(Z, mac),
  discoveryPendingPattern: () => REDIS_KEYS.discoveryPending(Z),
  ipxeChainHit: ([mac = '']) => deviceRedisKeys.ipxeChainHit(Z, mac),
  ipxeChainHitPattern: () => deviceRedisKeys.ipxeChainHit(Z, '*'),
  ipxeGiveup: ([mac = '']) => deviceRedisKeys.ipxeGiveUp(Z, mac),
  discoveryFetch: ([mac = '']) => deviceRedisKeys.discoveryFetch(Z, mac),
  discoveryIso: ([id = '']) => deviceRedisKeys.discoveryIso(Z, id),
  liveContact: ([ip = '']) => deviceRedisKeys.liveContact(Z, ip),
  liveSession: ([mac = '']) => deviceRedisKeys.liveSession(Z, mac),
  dhcpPxeDecision: ([mac = '']) => deviceRedisKeys.dhcpPxeDecision(Z, mac),
  dhcpPxeDecisionPattern: () => deviceRedisKeys.dhcpPxeDecision(Z, '*'),
  dhcpLease: ([ip = '']) => deviceRedisKeys.dhcpLease(Z, ip),
  dhcpLeasePattern: () => deviceRedisKeys.dhcpLease(Z, '*'),
  dhcpLeaseRevoke: ([ip = '']) => deviceRedisKeys.dhcpLeaseRevoke(Z, ip),
  dhcpLeaseRevokePattern: () => deviceRedisKeys.dhcpLeaseRevoke(Z, '*'),
  vrrpConfigScanPattern: () => `${Z}:${vrrpConfig('*')}`,
  dhcpConfigScanPattern: () => `${Z}:${dhcpConfig('*')}`,
  dnsPrefixConfigScanPattern: () => `${Z}:${dnsPrefixConfig('*')}`,
  dnsZoneConfigKey: () => `${Z}:${DNS_CONFIG_KEY}`,
  dhcpZoneConfigKey: () => `${Z}:${DHCP_ZONE_CONFIG_KEY}`,
  jobLogs: ([id = '']) => jobRedisKeys.jobLogs(Z, id),
  resultsWorkData: ([refId = '']) => resultsWorkDataKey(Z, refId),
};

const HUB_OUTSIDE_KEYS: Readonly<Record<string, (args: string[]) => string>> = {
  dnsRecordsKey: () => `${Z}:${DNS_RECORDS_KEY}`,
  bridgeInstance: ([instanceId = '']) => REDIS_KEYS.zctrlInstance(Z, instanceId),
  sagaPlan: ([planId = '']) => REDIS_KEYS.sagaPlanById(Z, planId),
  lifecycleQueue: () => `${Z}:${LIFECYCLE_QUEUE_NAME}`,
  collectionQueue: () => `${Z}:${COLLECTION_QUEUE_NAME}`,
  resultsQueue: () => `${Z}:${RESULTS_QUEUE_NAME}`,
  resultsQueueShared: () => `${RESULTS_PREFIX}:${RESULTS_QUEUE_NAME}`,
  solLogs: ([planId = '']) => jobRedisKeys.solLogs(Z, planId),
};

describe('hub-wire-keys-v1 golden corpus (hub builders)', () => {
  it('has a hub builder for every golden key', () => {
    expect(new Set(corpus.builders.map((v) => v.name))).toEqual(new Set(Object.keys(HUB_BUILDERS)));
    expect(new Set(corpus.outside_keys.map((v) => v.name))).toEqual(new Set(Object.keys(HUB_OUTSIDE_KEYS)));
  });

  it.each(corpus.builders.map((v) => [`${v.name}(${(v.args ?? []).join(', ')})`, v] as const))(
    '%s builds the golden wire key',
    (_label, vector) => {
      expect(HUB_BUILDERS[vector.name]?.(vector.args ?? [])).toBe(vector.wire);
    },
  );

  it.each(corpus.outside_keys.map((v) => [v.name, v] as const))('%s builds the golden wire key', (_label, vector) => {
    expect(HUB_OUTSIDE_KEYS[vector.name]?.(vector.args ?? [])).toBe(vector.wire);
  });

  it('normalizes a raw mac lookup to the same key the zone controller builds from its normalized mac', () => {
    expect(`${Z}:${deviceLookup('mac', 'AA:BB:CC:DD:EE:01')}`).toBe(
      corpus.builders.find((v) => v.name === 'deviceLookup')?.wire,
    );
  });
});
