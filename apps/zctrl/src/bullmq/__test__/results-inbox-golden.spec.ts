// Pins the plaintext ResultsService and DeviceHealthService enqueue on results:inbox to the results-inbox-payloads-v1
// golden corpus; the hub-side decode is pinned in apps/api/src/zctrl/queue/__test__/results-inbox-golden.spec.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadCorpus } from '../../__test__/load-corpus.js';
import { RedisClient } from '../../common/redis/redis-client/redis.client';
import type { RedisConfig } from '../../common/redis/redis-client/redis.config';
import { pxeTransfer } from '../../common/redis/redis-keys';
import { DeviceHealthService, type CheckDeviceHealthArgs } from '../../monitoring/device-health/device-health.service';
import type { PxeTransferMarker } from '../../tftp/tftp-link-health';
import { resetBullmqConfigForTests } from '../bullmq.config';
import { buildRenderRequestPayload, type BuildRenderRequestPayloadArgs } from '../results.payloads';
import { ResultsService, type OutboundPayload, type ResultsLogger, type ResultsQueue } from '../results.service';

import { FakeCasRedis } from '../../common/redis/redis-client/__test__/fake-cas-redis';

interface DeviceHealthProbes {
  icmp_reachable: boolean;
  brokkr_live_connected: boolean;
  pxe_transfer_marker: PxeTransferMarker | null;
}

type ResultCall =
  | { call: 'enqueueResult'; args: Parameters<ResultsService['enqueueResult']>[0] }
  | { call: 'enqueueJobCompleted'; args: Parameters<ResultsService['enqueueJobCompleted']>[0] }
  | { call: 'enqueueDiscoveryComplete'; args: Parameters<ResultsService['enqueueDiscoveryComplete']>[0] }
  | { call: 'enqueuePhoneHome'; args: Parameters<ResultsService['enqueuePhoneHome']>[0] }
  | { call: 'enqueueSecretRevealed'; args: Parameters<ResultsService['enqueueSecretRevealed']>[0] }
  | { call: 'enqueueAgentSession'; args: Parameters<ResultsService['enqueueAgentSession']>[0] }
  | { call: 'checkDeviceHealth'; args: CheckDeviceHealthArgs; service_job_id: string; probes: DeviceHealthProbes }
  | { call: 'buildRenderRequestPayload'; args: BuildRenderRequestPayloadArgs };

type ResultVector = ResultCall & { name: string; job_name: string; bytes: string };

interface ResultsCorpus {
  version: string;
  zone_id: string;
  now_ms: number;
  vectors: ResultVector[];
}

interface Added {
  name: string;
  data: OutboundPayload;
}

const corpus = loadCorpus<ResultsCorpus>({
  name: 'results-inbox-payloads-v1',
  sha256: '0471d48fb93ff1d8ac807a4d96cc70b4561845b9c70272b6ce5cc35e5b4eaf8f',
  minVectors: { vectors: 14 },
});

const SILENT: ResultsLogger = { info: async () => {}, warning: async () => {} };

const REDIS_CONFIG: RedisConfig = {
  url: 'redis://localhost:6379/0',
  host: 'localhost',
  port: 6379,
  username: '',
  password: '',
  db: 0,
  tls: false,
  tlsCaCert: '',
  prefix: corpus.zone_id,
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

function makeResultsService(added: Added[]): ResultsService {
  const queue: ResultsQueue = {
    name: 'inbox',
    add: async (name, data) => {
      added.push({ name, data });
      return {};
    },
  };
  return new ResultsService(
    { getResultsQueue: async () => queue, resetSharedOpsStateOnConnectionError: async () => true },
    { getResultsRedis: async () => null, resetSharedOpsStateOnConnectionError: async () => true },
    { get: () => null },
    { getZoneId: () => corpus.zone_id },
    SILENT,
  );
}

async function checkDeviceHealth(
  vector: Extract<ResultCall, { call: 'checkDeviceHealth' }>,
  added: Added[],
): Promise<void> {
  const redis = new RedisClient(REDIS_CONFIG, async () => new FakeCasRedis());
  if (vector.probes.pxe_transfer_marker !== null && vector.args.deviceId) {
    await redis.set(pxeTransfer(vector.args.deviceId), JSON.stringify(vector.probes.pxe_transfer_marker));
  }
  const service = new DeviceHealthService(vector.service_job_id, {
    icmpFactory: {
      create: () => ({
        executePingTest: async () => ({
          result: 'success',
          metrics: { icmpping: vector.probes.icmp_reachable ? 1 : 0 },
        }),
      }),
    },
    hydraOsLiveFactory: {
      create: async () => ({
        testDeviceConnectivity: async () => ({ connected: vector.probes.brokkr_live_connected }),
      }),
    },
    resultsRedis: { get: async () => redis },
    resultsQueue: {
      get: async () => ({
        add: async (name, data) => {
          added.push({ name, data });
          return {};
        },
      }),
    },
    jobStorage: { getBullmqPrefix: () => corpus.zone_id },
  });
  await service.checkDeviceHealth(vector.args);
}

async function emit(vector: ResultCall, added: Added[]): Promise<string | undefined> {
  const service = makeResultsService(added);
  switch (vector.call) {
    case 'enqueueResult':
      await service.enqueueResult(vector.args);
      return undefined;
    case 'enqueueJobCompleted':
      await service.enqueueJobCompleted(vector.args);
      return undefined;
    case 'enqueueDiscoveryComplete':
      await service.enqueueDiscoveryComplete(vector.args);
      return undefined;
    case 'enqueuePhoneHome':
      await service.enqueuePhoneHome(vector.args);
      return undefined;
    case 'enqueueSecretRevealed':
      await service.enqueueSecretRevealed(vector.args);
      return undefined;
    case 'enqueueAgentSession':
      await service.enqueueAgentSession(vector.args);
      return undefined;
    case 'checkDeviceHealth':
      await checkDeviceHealth(vector, added);
      return undefined;
    case 'buildRenderRequestPayload':
      return JSON.stringify(buildRenderRequestPayload(vector.args));
  }
}

beforeEach(() => {
  vi.stubEnv('BROKKR_ZONE_ID', corpus.zone_id);
  resetBullmqConfigForTests();
  vi.spyOn(Date, 'now').mockReturnValue(corpus.now_ms);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetBullmqConfigForTests();
});

describe('results-inbox-payloads-v1 golden corpus (zone-controller writers)', () => {
  it.each(corpus.vectors.map((v) => [v.name, v] as const))('%s enqueues the golden plaintext', async (_l, v) => {
    const added: Added[] = [];
    const built = await emit(v, added);

    if (built !== undefined) {
      expect(built).toBe(v.bytes);
      expect(v.job_name).toBe('render.request');
      return;
    }
    expect(added.map((a) => [a.name, JSON.stringify(a.data)])).toEqual([[v.job_name, v.bytes]]);
  });
});
