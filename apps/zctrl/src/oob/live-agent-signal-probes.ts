import type { LiveAgentSignals } from '@repo/hub-zctrl-protocol';

import { readAgentSessions } from '../agent/session-record/agent-session-record';
import type { RedisService } from '../common/redis/redis.service';
import type { LiveAgentSignalProbes } from '../hydraos-live/live-agent-signals';
import { listChainMarkers } from '../hydraos-live/live-cause.diagnostic';
import type { IcmpServiceFactory } from '../monitoring/icmp/icmp.types';
import { pingOnce, singlePingAdapter } from '../monitoring/icmp/ping-once';

import { credsFromPayload } from './power/power-control-context';
import type { PowerManagementServiceFactoryLike } from './power/power-management-service.types';

function powerWord(state: string): LiveAgentSignals['bmc_power'] {
  return state === 'on' || state === 'off' ? state : 'unknown';
}

export function buildLiveAgentSignalProbes(
  icmp: IcmpServiceFactory,
  power: PowerManagementServiceFactoryLike,
  store: Pick<RedisService, 'get' | 'hgetall' | 'scan'>,
): LiveAgentSignalProbes {
  const singlePing = singlePingAdapter(icmp);
  return {
    ping: (jobId, ip) => pingOnce(singlePing.create(jobId), ip),
    powerState: async (jobId, payload) =>
      powerWord(await (await power.create(jobId)).powerStatus(credsFromPayload(payload))),
    sessions: (deviceId) => readAgentSessions(store, deviceId),
    latestBootAtMs: async (deviceId) => {
      const boots = (await listChainMarkers(store)).filter((boot) => boot.marker.deviceId === deviceId);
      return boots.length === 0 ? null : Math.max(...boots.map((boot) => boot.marker.atMs));
    },
  };
}
