// Pins the presence hash a leader heartbeat writes to the bridge-presence-v1 golden corpus; the hub-side
// decode of the same hashes is pinned in apps/api/src/dcim-zctrls/__test__/zctrl-presence-golden.spec.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { resetBullmqConfigForTests } from '../../bullmq/bullmq.config';
import { loadCorpus } from '../../__test__/load-corpus.js';
import {
  resetDhcpStandbyHealthGetterForTests,
  setDhcpStandbyHealthGetter,
} from '../../composition/dhcp-standby-health-holder';
import type { DhcpStandbyHealth } from '../../dhcp/dhcp-manager.service';
import { ContextLogger } from '../../logger/logger.service';
import { resetActiveZctrlPluginsForTests, setActiveZctrlPlugins } from '../../plugin-host/active-plugins-holder';
import { clearSagaRegistry, registerSagaDef } from '../../saga-framework/saga-registry';
import { buildLeaderConfig } from '../leader-election.config';
import {
  LeaderElectionService,
  type InterfaceEntry,
  type LeaderCache,
  type VersionInfo,
} from '../leader-election.service';

interface PresenceVector {
  name: string;
  inputs: {
    instance_id: string;
    is_leader: boolean;
    now_ms: number;
    versions: VersionInfo;
    interfaces: InterfaceEntry[];
    active_plugins: Array<{ id: string; version: string }>;
    sagas: string[];
    dhcp_standby_health: DhcpStandbyHealth | null;
  };
  key: string;
  wire: string;
  mapping: Record<string, string>;
}

interface PresenceCorpus {
  version: string;
  zone_id: string;
  registry_ttl_seconds: number;
  vectors: PresenceVector[];
}

const corpus = loadCorpus<PresenceCorpus>({
  name: 'bridge-presence-v1',
  sha256: '99f1e032227cb09114e4f3f099710b1b06efb560f23a67796377c2903a6b82ab',
  minVectors: { vectors: 3 },
});

interface HsetCall {
  key: string;
  mapping: Record<string, string>;
  ttlSeconds: number;
}

function recordingCache(isLeader: boolean, hsets: HsetCall[]): LeaderCache {
  return {
    setNx: async () => isLeader,
    renewIfOwner: async () => isLeader,
    deleteIfOwner: async () => true,
    get: async () => 'another-zctrl',
    hset: async (key, mapping, opts) => {
      hsets.push({ key, mapping, ttlSeconds: opts.ttlSeconds });
      return 1;
    },
    hgetall: async () => ({}),
    delete: async () => 0,
    scan: async () => [],
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  resetBullmqConfigForTests();
  vi.restoreAllMocks();
  resetActiveZctrlPluginsForTests();
  resetDhcpStandbyHealthGetterForTests();
  clearSagaRegistry();
});

describe('bridge-presence-v1 golden corpus (zone-controller writer)', () => {
  it.each(corpus.vectors.map((v) => [v.name, v] as const))('%s writes the golden presence hash', async (_l, v) => {
    const hsets: HsetCall[] = [];
    vi.stubEnv('BROKKR_ZONE_ID', corpus.zone_id);
    resetBullmqConfigForTests();
    vi.spyOn(Date, 'now').mockReturnValue(v.inputs.now_ms);
    setActiveZctrlPlugins(v.inputs.active_plugins);
    clearSagaRegistry();
    for (const name of v.inputs.sagas) registerSagaDef({ name, steps: [], payloadSchema: z.object({}) });
    setDhcpStandbyHealthGetter(() => v.inputs.dhcp_standby_health);
    const service = new LeaderElectionService(
      recordingCache(v.inputs.is_leader, hsets),
      { enumerate: async () => v.inputs.interfaces },
      () => v.inputs.versions,
      new ContextLogger(),
      buildLeaderConfig({ BRIDGE_HOSTNAME: v.inputs.instance_id }),
      'golden',
    );

    await service.heartbeat();

    expect(hsets).toEqual([{ key: v.key, mapping: v.mapping, ttlSeconds: corpus.registry_ttl_seconds }]);
    expect(Object.keys(hsets[0]?.mapping ?? {})).toEqual(Object.keys(v.mapping));
    expect(v.wire).toBe(`${corpus.zone_id}:${v.key}`);
  });
});
