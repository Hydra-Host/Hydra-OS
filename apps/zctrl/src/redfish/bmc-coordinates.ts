import { isSimulatedBmc } from '@repo/monitoring-common';
import { type RedfishConfig, buildRedfishConfig } from './redfish.config.js';

export interface BmcCoordinates {
  readonly protocol: 'http' | 'https';
  readonly port: number;
}

function realBmc(config: RedfishConfig): BmcCoordinates {
  return { protocol: 'https', port: config.realRedfishPort };
}

export function bmcCoordinates(bmcIp: string, env: NodeJS.ProcessEnv = process.env): BmcCoordinates {
  const config = buildRedfishConfig(env);
  const sim = { enabled: config.localSimulationEnabled, cidr: config.simBmcCidr, port: config.simRedfishPort };
  return isSimulatedBmc(bmcIp, sim) ? { protocol: 'http', port: sim.port } : realBmc(config);
}

// redfishProbeCoordinates returns at most the real BMC and the simulated one
export const REDFISH_PROBE_COORDINATES_MAX = 2;

export function redfishProbeCoordinates(ip: string, env: NodeJS.ProcessEnv = process.env): BmcCoordinates[] {
  const coords = bmcCoordinates(ip, env);
  return coords.protocol === 'http' ? [realBmc(buildRedfishConfig(env)), coords] : [coords];
}
