import {
  parseStrictPort,
  redfishTlsVerifyFrom,
  simRedfishConfigFrom,
  simRedfishEnvShape,
  strictPortEnvVar,
} from '@repo/monitoring-common';
import { z } from 'zod';

const envSchema = z.object({
  BROKKR_ENV: z.string().optional(),
  HH_ENV: z.string().optional(),
  ENVIRONMENT: z.string().optional(),
  // LOCAL_SIMULATION_ENABLED, SIM_BMC_CIDR and SIM_REDFISH_PORT, read the way telegraf-manager reads them
  ...simRedfishEnvShape,
  NETWORK_REDFISH_PORT: strictPortEnvVar,
  REDFISH_TLS_VERIFY: z.string().optional(),
});

export interface RedfishConfig {
  hydraOsEnv: string;
  localSimulationEnabled: boolean;
  realRedfishPort: number;
  simRedfishPort: number;
  simBmcCidr: string | null;
  tlsVerify: boolean;
}

export function buildRedfishConfig(env: NodeJS.ProcessEnv = process.env): RedfishConfig {
  const parsed = envSchema.parse(env);
  const sim = simRedfishConfigFrom(parsed);
  return {
    hydraOsEnv: parsed.BROKKR_ENV ?? parsed.HH_ENV ?? parsed.ENVIRONMENT ?? '',
    localSimulationEnabled: sim.enabled,
    realRedfishPort: parseStrictPort(parsed.NETWORK_REDFISH_PORT, 443),
    simRedfishPort: sim.port,
    simBmcCidr: sim.cidr,
    tlsVerify: redfishTlsVerifyFrom(parsed.REDFISH_TLS_VERIFY),
  };
}

export function isRedfishTlsVerificationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return buildRedfishConfig(env).tlsVerify;
}

export const redfishRejectUnauthorized = isRedfishTlsVerificationEnabled;

export function redfishTlsVerificationDisabledReason(_env: NodeJS.ProcessEnv = process.env): string {
  return 'REDFISH_TLS_VERIFY is not set';
}

export function redfishTlsVerificationDisabledMessage(host?: string, env: NodeJS.ProcessEnv = process.env): string {
  const target = host ? ` for BMC ${host}` : '';
  return (
    `Redfish TLS certificate verification is DISABLED${target}; BMC credentials and responses are ` +
    `exposed to MITM on the OOB network. Verification is off because ${redfishTlsVerificationDisabledReason(env)}. ` +
    `Set REDFISH_TLS_VERIFY=true to enable verification for a CA-trusted BMC fleet.`
  );
}

let warnedTlsVerificationDisabled = false;
export function warnRedfishTlsVerificationDisabledOnce(
  log: (message: string) => void,
  host?: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (warnedTlsVerificationDisabled) return;
  warnedTlsVerificationDisabled = true;
  log(redfishTlsVerificationDisabledMessage(host, env));
}

export function resetRedfishTlsVerificationDisabledWarningForTest(): void {
  warnedTlsVerificationDisabled = false;
}

export { isTlsCertVerificationError, redfishTlsVerificationFailureHint } from '@repo/monitoring-common';

export function getHydraOsEnv(env: NodeJS.ProcessEnv = process.env): string {
  return buildRedfishConfig(env).hydraOsEnv;
}

export function isLocalSimulationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return buildRedfishConfig(env).localSimulationEnabled;
}
