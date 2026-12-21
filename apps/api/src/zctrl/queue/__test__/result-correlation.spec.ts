import { describe, expect, it } from 'vitest';
import {
  decideMissingRow,
  describeMissingRow,
  describeResultCorrelationMode,
  RESULT_CORRELATION_MODE_ENV,
  resolveResultCorrelationMode,
} from '../result-correlation';

const withSetting = (value: string) => ({ [RESULT_CORRELATION_MODE_ENV]: value });

describe('resolveResultCorrelationMode', () => {
  it('defaults to observe', () => {
    expect(resolveResultCorrelationMode({})).toBe('observe');
  });

  it.each(['enforce', 'ENFORCE', ' enforce '])('reads %j as enforce', (value) => {
    expect(resolveResultCorrelationMode(withSetting(value))).toBe('enforce');
  });

  it.each(['observe', 'enforced', 'on', ''])('reads %j as observe', (value) => {
    expect(resolveResultCorrelationMode(withSetting(value))).toBe('observe');
  });
});

describe('describeResultCorrelationMode', () => {
  it('describes the default with no warning', () => {
    expect(describeResultCorrelationMode({})).toEqual({ info: 'result correlation mode: observe', warning: null });
  });

  it('describes enforce with no warning', () => {
    expect(describeResultCorrelationMode(withSetting('enforce'))).toEqual({
      info: 'result correlation mode: enforce',
      warning: null,
    });
  });

  it('warns about an unknown value and falls back to observe', () => {
    expect(describeResultCorrelationMode(withSetting('enforced'))).toEqual({
      info: 'result correlation mode: observe',
      warning: 'HYDRAOS_RESULT_CORRELATION_MODE has the unknown value enforced, using observe',
    });
  });
});

describe('decideMissingRow', () => {
  const modes = ['observe', 'enforce'] as const;

  it.each(modes)('refuses a caller that requires a row in %s mode, exempt or not', (mode) => {
    for (const exempt of [true, false]) {
      for (const zoneMatches of [true, false]) {
        expect(decideMissingRow({ requireJobRow: true, exempt, zoneMatches, mode })).toBe('refuse');
      }
    }
  });

  it('observes a result that is not exempt in observe mode', () => {
    expect(decideMissingRow({ requireJobRow: false, exempt: false, zoneMatches: true, mode: 'observe' })).toBe(
      'observe',
    );
  });

  it('refuses a result that is not exempt in enforce mode', () => {
    expect(decideMissingRow({ requireJobRow: false, exempt: false, zoneMatches: true, mode: 'enforce' })).toBe(
      'refuse',
    );
  });

  it.each(modes)('proceeds for an exempt result of the owning zone in %s mode', (mode) => {
    expect(decideMissingRow({ requireJobRow: false, exempt: true, zoneMatches: true, mode })).toBe('proceed');
  });

  it('observes an exempt result of another zone in observe mode', () => {
    expect(decideMissingRow({ requireJobRow: false, exempt: true, zoneMatches: false, mode: 'observe' })).toBe(
      'observe_zone',
    );
  });

  it('refuses an exempt result of another zone in enforce mode', () => {
    expect(decideMissingRow({ requireJobRow: false, exempt: true, zoneMatches: false, mode: 'enforce' })).toBe(
      'refuse_zone',
    );
  });
});

describe('describeMissingRow', () => {
  const base = { planId: 'plan-1', deviceId: 'device-1' };
  const refusal = 'No Job or LifecycleJob row for plan plan-1; refusing result for device device-1';

  it('refuses a result with no row in enforce mode and counts it', () => {
    expect(describeMissingRow({ ...base, mode: 'enforce' })).toEqual({
      gate: 'skip',
      level: 'error',
      message: refusal,
      reason: 'uncorrelated_plan',
    });
  });

  it('proceeds with a warning and a counter in observe mode', () => {
    expect(describeMissingRow({ ...base, mode: 'observe' })).toEqual({
      gate: 'proceed',
      level: 'warn',
      message: 'WOULD REFUSE result for plan plan-1: no Job or LifecycleJob row (device device-1)',
      reason: 'uncorrelated_plan_observed',
    });
  });

  it.each(['observe', 'enforce'] as const)('skips a required row without a counter in %s mode', (mode) => {
    expect(describeMissingRow({ ...base, mode, requireJobRow: true })).toEqual({
      gate: 'skip',
      level: 'error',
      message:
        'No Job or LifecycleJob row for plan plan-1; refusing to fail device device-1 on an uncorrelated zone controller plan',
    });
  });

  it.each(['observe', 'enforce'] as const)('proceeds silently for an exempt result of the owning zone in %s mode', (mode) => {
    expect(
      describeMissingRow({
        ...base,
        mode,
        exemption: { resultKind: 'device_health' },
        exemptZone: { deviceZoneId: 'zone-a', senderZone: 'zone-a' },
      }),
    ).toEqual({ gate: 'proceed' });
  });

  it('proceeds with a warning for an exempt result of another zone in observe mode', () => {
    expect(
      describeMissingRow({
        ...base,
        mode: 'observe',
        exemption: { resultKind: 'device_health' },
        exemptZone: { deviceZoneId: 'zone-a', senderZone: 'zone-b' },
      }),
    ).toEqual({
      gate: 'proceed',
      level: 'warn',
      message: 'WOULD REFUSE result for device device-1: zone zone-b does not own it',
      reason: 'exempt_zone_mismatch_observed',
    });
  });

  it('skips an exempt result of another zone in enforce mode', () => {
    expect(
      describeMissingRow({
        ...base,
        mode: 'enforce',
        exemption: { resultKind: 'device_health' },
        exemptZone: { deviceZoneId: 'zone-a', senderZone: 'zone-b' },
      }),
    ).toEqual({
      gate: 'skip',
      level: 'error',
      message: 'Refusing result for device device-1: zone zone-b does not own it',
      reason: 'exempt_zone_mismatch',
    });
  });
});
