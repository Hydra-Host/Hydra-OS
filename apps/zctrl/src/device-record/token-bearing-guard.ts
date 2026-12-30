import { isBootIntentLive } from '@repo/hub-zctrl-protocol';

import { logWarning } from '../logger/logger.service.js';

import {
  enforceClientBinding,
  evaluateClientBinding,
  type ClientBindingDeps,
  type ClientBindingMode,
  type ObserveEnforceMode,
  resolveObserveEnforceMode,
} from './client-device-binding.js';
import { isPlaceholder, type DeviceRecord } from './device-record.schema.js';

export type BootIntentMode = ObserveEnforceMode;

export const BOOT_INTENT_MODE_ENV = 'HYDRAOS_BOOT_INTENT_MODE';

export function resolveBootIntentMode(env: NodeJS.ProcessEnv = process.env): BootIntentMode {
  return resolveObserveEnforceMode(BOOT_INTENT_MODE_ENV, env);
}

export function describeBootIntentMode(mode: BootIntentMode): string | null {
  if (mode === 'enforce') return null;
  return (
    `${BOOT_INTENT_MODE_ENV} is 'observe': a boot that the hub did not start is LOGGED BUT NOT REFUSED, ` +
    "so a device with no open job still gets a device credential. Review the 'WOULD REFUSE' lines, " +
    `then set ${BOOT_INTENT_MODE_ENV} to 'enforce'.`
  );
}

export type TokenBearingRoute = 'initrd' | 'chain-custom';

export interface TokenBearingQuery {
  route: TokenBearingRoute;
  clientIp: string;
  deviceId: string | null;
  mac: string | null;
  subject: string;
}

export interface TokenBearingDeps extends ClientBindingDeps {
  getDeviceRecord(deviceId: string, jobId: string): Promise<DeviceRecord | null>;
  nowMs(): number;
}

export interface TokenBearingModes {
  binding: ClientBindingMode;
  bootIntent: BootIntentMode;
}

export type TokenBearingDecision =
  | { serve: true; grants: 'device' | 'discovery'; planId: string | null }
  | { serve: false; reason: 'unbound' | 'no-record' | 'no-intent' | 'intent-expired' | 'unknown-subject' };

export async function decideTokenBearing(
  deps: TokenBearingDeps,
  query: TokenBearingQuery,
  modes: TokenBearingModes,
  jobId: string,
): Promise<TokenBearingDecision> {
  const logContext = { route: query.route, clientIp: query.clientIp, subject: query.subject, jobId };
  const logMeta = { jobId, appClassName: 'token-bearing-guard' };

  if (query.deviceId === null && query.mac === null) {
    const serve = await enforceClientBinding({ bound: false, reason: 'unknown-subject' }, modes.binding, logContext);
    return serve ? { serve: true, grants: 'discovery', planId: null } : { serve: false, reason: 'unknown-subject' };
  }
  // a named device is proven by the lease of the caller address, never by a MAC that the caller sends
  const evidence = await evaluateClientBinding(
    deps,
    { clientIp: query.clientIp, deviceId: query.deviceId, mac: query.deviceId === null ? query.mac : null },
    jobId,
  );
  if (!(await enforceClientBinding(evidence, modes.binding, logContext))) return { serve: false, reason: 'unbound' };
  if (query.deviceId === null) return { serve: true, grants: 'discovery', planId: null };

  const record = await deps.getDeviceRecord(query.deviceId, jobId);
  if (record === null || isPlaceholder(record)) {
    await logWarning(`boot-intent REFUSED route=${query.route} subject=${query.subject} reason=no-record`, logMeta);
    return { serve: false, reason: 'no-record' };
  }

  const intent = record.bootIntent;
  if (intent === undefined) {
    await logWarning(`boot-intent no-data route=${query.route} subject=${query.subject}`, logMeta);
    return { serve: true, grants: 'device', planId: null };
  }
  if (intent !== null && isBootIntentLive(intent, deps.nowMs())) {
    return { serve: true, grants: 'device', planId: intent.plan_id };
  }
  const reason = intent === null ? 'no-intent' : 'intent-expired';
  const verb = modes.bootIntent === 'enforce' ? 'REFUSED' : 'WOULD REFUSE';
  await logWarning(
    `boot-intent ${verb} route=${query.route} subject=${query.subject} reason=${reason} mode=${modes.bootIntent}`,
    logMeta,
  );
  return modes.bootIntent === 'enforce' ? { serve: false, reason } : { serve: true, grants: 'device', planId: null };
}
