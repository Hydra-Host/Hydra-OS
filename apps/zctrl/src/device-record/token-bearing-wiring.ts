import { deviceRecord } from '../common/redis/redis-keys.js';
import type { RedisService } from '../common/redis/redis.service.js';
import type { NetplanAtomService } from '../zctrl-network/netplan-atom.service.js';

import { readAtom } from './atom/atom-fetcher.js';
import { resolveClientBindingMode } from './client-device-binding.js';
import { deviceRecordSchema } from './device-record.schema.js';
import { isResolveOutcome, type DeviceRecordService } from './device-record.service.js';
import {
  decideTokenBearing,
  resolveBootIntentMode,
  type TokenBearingDecision,
  type TokenBearingQuery,
} from './token-bearing-guard.js';

export type TokenBearingGuard = (query: TokenBearingQuery, jobId: string) => Promise<TokenBearingDecision>;

// the one wiring of both credential-bearing routes: modes are read per call so a settings change needs no restart
export function createTokenBearingGuard(
  redis: RedisService,
  records: DeviceRecordService,
  netplan: NetplanAtomService,
): TokenBearingGuard {
  const deps = {
    getRaw: (key: string, lookupJobId: string) => redis.get(key, lookupJobId),
    resolveDeviceIdByMac: async (mac: string, lookupJobId: string) => {
      const record = await records.resolveByPointerOnly({ mac }, lookupJobId);
      return isResolveOutcome(record) ? null : record.id;
    },
    getNetplan: (deviceId: string, lookupJobId: string) => netplan.getLiveNetplan(deviceId, { jobId: lookupJobId }),
    getDeviceRecord: (deviceId: string, lookupJobId: string) =>
      readAtom(redis, deviceRecord(deviceId), deviceRecordSchema, { jobId: lookupJobId }),
    nowMs: () => Date.now(),
  };
  return (query, jobId) =>
    decideTokenBearing(
      deps,
      query,
      { binding: resolveClientBindingMode(), bootIntent: resolveBootIntentMode() },
      jobId,
    );
}
