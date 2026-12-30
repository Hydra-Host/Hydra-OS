import type { RedisService } from '../common/redis/redis.service.js';
import type { NetplanAtomService } from '../zctrl-network/netplan-atom.service.js';

import { resolveClientBindingMode, type ClientBindingDeps } from './client-device-binding.js';
import { isResolveOutcome, type DeviceRecordService } from './device-record.service.js';
import {
  decideTokenBearing,
  resolveBootIntentMode,
  type TokenBearingDecision,
  type TokenBearingQuery,
} from './token-bearing-guard.js';

export function createClientBindingDeps(
  redis: RedisService,
  records: DeviceRecordService,
  netplan: NetplanAtomService,
  isOwnAddress?: (clientIp: string) => boolean,
): ClientBindingDeps {
  return {
    getRaw: (key, lookupJobId) => redis.get(key, lookupJobId),
    resolveDeviceIdByMac: async (mac, lookupJobId) => {
      const record = await records.resolveByPointerOnly({ mac }, lookupJobId);
      return isResolveOutcome(record) ? null : record.id;
    },
    getNetplan: (deviceId, lookupJobId) => netplan.getLiveNetplan(deviceId, { jobId: lookupJobId }),
    ...(isOwnAddress ? { isOwnAddress } : {}),
  };
}

export type TokenBearingGuard = (query: TokenBearingQuery, jobId: string) => Promise<TokenBearingDecision>;

// the one wiring of both credential-bearing routes: modes are read per call so a settings change needs no restart
export function createTokenBearingGuard(
  redis: RedisService,
  records: DeviceRecordService,
  netplan: NetplanAtomService,
): TokenBearingGuard {
  const deps = {
    ...createClientBindingDeps(redis, records, netplan),
    getDeviceRecord: (deviceId: string, lookupJobId: string) => records.fetchRecord(deviceId, lookupJobId),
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
