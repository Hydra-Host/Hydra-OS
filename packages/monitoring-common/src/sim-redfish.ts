import { ipInCidr } from '@repo/utils';
import { z } from 'zod';

// One reading of the simulated-BMC env for the zone controller and telegraf-manager, so both pick the same
// coordinates for a BMC. With LOCAL_SIMULATION_ENABLED on, an unset SIM_BMC_CIDR simulates every BMC.
export const SIM_REDFISH_DEFAULT_PORT = 8443;

// python int() parity, as zctrl-network/network.config.ts declared these variables before the move
const STRICT_INT_PATTERN = /^\s*[+-]?\d+(?:_\d+)*\s*$/;

export const strictPortEnvVar = z.string().regex(STRICT_INT_PATTERN, 'invalid integer').optional();

// the pattern admits PEP-515 underscores that parseInt would truncate at the first one; a port outside
// 1..65535 can never form an origin, so every reader fails at boot instead of probing http://<bmc>:99999
export function parseStrictPort(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const port = Number.parseInt(value.replace(/_/g, ''), 10);
  if (port < 1 || port > 65535) throw new RangeError(`port ${value.trim()} is outside 1-65535`);
  return port;
}

// spread into an env schema so the raw values validate the same way in every reader
export const simRedfishEnvShape = {
  LOCAL_SIMULATION_ENABLED: z.string().optional(),
  SIM_BMC_CIDR: z.string().trim().optional(),
  SIM_REDFISH_PORT: strictPortEnvVar,
};

export interface SimRedfishConfig {
  readonly enabled: boolean;
  // null simulates every BMC
  readonly cidr: string | null;
  readonly port: number;
}

export function simRedfishConfigFrom(env: {
  LOCAL_SIMULATION_ENABLED?: string | undefined;
  SIM_BMC_CIDR?: string | undefined;
  SIM_REDFISH_PORT?: string | undefined;
}): SimRedfishConfig {
  return {
    enabled: (env.LOCAL_SIMULATION_ENABLED ?? 'false').toLowerCase() === 'true',
    // an empty value means unset, so a blank line in an env file never turns into a cidr that matches nothing
    cidr: env.SIM_BMC_CIDR?.trim() || null,
    port: parseStrictPort(env.SIM_REDFISH_PORT, SIM_REDFISH_DEFAULT_PORT),
  };
}

export function isSimulatedBmc(bmcIp: string, sim: SimRedfishConfig): boolean {
  return sim.enabled && (sim.cidr === null || ipInCidr(bmcIp, sim.cidr));
}

// the simulator's plain-http origin for a simulated BMC; undefined keeps the real https coordinates
export function simRedfishOrigin(bmcIp: string, sim: SimRedfishConfig): string | undefined {
  return isSimulatedBmc(bmcIp, sim) ? `http://${bmcIp}:${sim.port}` : undefined;
}
