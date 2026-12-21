import { isUncorrelatedByDesign, type ResultExemptionInput } from '@repo/hub-zctrl-protocol';

export type ResultCorrelationMode = 'observe' | 'enforce';

export const RESULT_CORRELATION_MODE_ENV = 'HYDRAOS_RESULT_CORRELATION_MODE';

function normalizedSetting(env: NodeJS.ProcessEnv): string {
  return (env[RESULT_CORRELATION_MODE_ENV] ?? '').trim().toLowerCase();
}

export function resolveResultCorrelationMode(env: NodeJS.ProcessEnv = process.env): ResultCorrelationMode {
  return normalizedSetting(env) === 'enforce' ? 'enforce' : 'observe';
}

export function describeResultCorrelationMode(env: NodeJS.ProcessEnv = process.env): {
  info: string;
  warning: string | null;
} {
  const mode = resolveResultCorrelationMode(env);
  const value = normalizedSetting(env);
  const unknown = value !== '' && value !== 'observe' && value !== 'enforce';
  return {
    info: `result correlation mode: ${mode}`,
    warning: unknown ? `${RESULT_CORRELATION_MODE_ENV} has the unknown value ${value}, using observe` : null,
  };
}

export type MissingRowDecision = 'proceed' | 'observe' | 'refuse' | 'observe_zone' | 'refuse_zone';

export function decideMissingRow(input: {
  requireJobRow: boolean;
  exempt: boolean;
  zoneMatches: boolean;
  mode: ResultCorrelationMode;
}): MissingRowDecision {
  if (input.requireJobRow) return 'refuse';
  if (!input.exempt) return input.mode === 'enforce' ? 'refuse' : 'observe';
  if (input.zoneMatches) return 'proceed';
  return input.mode === 'enforce' ? 'refuse_zone' : 'observe_zone';
}

export type MissingRowOptions = {
  requireJobRow?: boolean;
  exemption?: ResultExemptionInput;
  exemptZone?: { deviceZoneId: string | null; senderZone: string };
  observed?: Set<string>;
};

export type MissingRowOutcome =
  | { gate: 'proceed'; level?: undefined; message?: undefined; reason?: undefined }
  | { gate: 'proceed' | 'skip'; level: 'warn' | 'error'; message: string; reason?: string };

export function describeMissingRow(
  input: MissingRowOptions & { planId: string; deviceId: string; mode: ResultCorrelationMode },
): MissingRowOutcome {
  const { planId, deviceId, exemptZone } = input;
  const decision = decideMissingRow({
    requireJobRow: input.requireJobRow === true,
    exempt: input.exemption !== undefined && isUncorrelatedByDesign(input.exemption),
    zoneMatches: exemptZone === undefined || exemptZone.deviceZoneId === exemptZone.senderZone,
    mode: input.mode,
  });
  switch (decision) {
    case 'proceed':
      return { gate: 'proceed' };
    case 'refuse':
      if (input.requireJobRow) {
        return {
          gate: 'skip',
          level: 'error',
          message: `No Job or LifecycleJob row for plan ${planId}; refusing to fail device ${deviceId} on an uncorrelated zone controller plan`,
        };
      }
      return {
        gate: 'skip',
        level: 'error',
        message: `No Job or LifecycleJob row for plan ${planId}; refusing result for device ${deviceId}`,
        reason: 'uncorrelated_plan',
      };
    case 'observe':
      return {
        gate: 'proceed',
        level: 'warn',
        message: `WOULD REFUSE result for plan ${planId}: no Job or LifecycleJob row (device ${deviceId})`,
        reason: 'uncorrelated_plan_observed',
      };
    case 'observe_zone':
      return {
        gate: 'proceed',
        level: 'warn',
        message: `WOULD REFUSE result for device ${deviceId}: zone ${exemptZone?.senderZone} does not own it`,
        reason: 'exempt_zone_mismatch_observed',
      };
    case 'refuse_zone':
      return {
        gate: 'skip',
        level: 'error',
        message: `Refusing result for device ${deviceId}: zone ${exemptZone?.senderZone} does not own it`,
        reason: 'exempt_zone_mismatch',
      };
  }
}
