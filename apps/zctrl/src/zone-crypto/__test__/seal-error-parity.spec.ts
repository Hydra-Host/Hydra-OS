// Pins the zone controller's envelope error classes and constants as observed before they moved to @repo/crypto.
import { SealKeyUnknownError as CryptoSealKeyUnknownError, SealOpenError as CryptoSealOpenError } from '@repo/crypto';
import { describe, expect, it } from 'vitest';

import * as outbound from '../../bullmq/seal-outbound-payload';
import * as bullmqBarrel from '../../bullmq/sealed-envelope';
import { SealKeyUnknownError, SealOpenError } from '../auth-dh.types';
import * as envelopeTypes from '../sealed-envelope.types';

const CONSTANTS: Record<string, string | number> = {
  FRESHNESS_WINDOW_MS: 300_000,
  SKEW_TOLERANCE_MS: 60_000,
  DIRECTION_HUB_TO_ZCTRL: 'hub_to_bridge',
  DIRECTION_ZCTRL_TO_HUB: 'bridge_to_hub',
  CURRENT_AAD_VERSION: 1,
  CURRENT_ENVELOPE_VERSION: 1,
  REASON_KEY_UNKNOWN: 'key_unknown',
  REASON_SEAL_FAILED: 'seal_failed',
  REASON_TAMPER: 'tamper',
  REASON_STALE: 'stale',
  REASON_FUTURE_SKEW: 'future_skew',
  REASON_ROUTING_MISMATCH: 'routing_mismatch',
  REASON_MALFORMED_ENVELOPE: 'malformed_envelope',
};

const KEYS = ['zoneId', 'jobId', 'direction', 'reason', 'name'];

describe('envelope constants', () => {
  it.each(Object.entries(CONSTANTS))('%s keeps its value in sealed-envelope.types', (name, value) => {
    expect(Reflect.get(envelopeTypes, name)).toBe(value);
  });

  it.each(Object.entries(CONSTANTS))('%s keeps its value in the bullmq barrel', (name, value) => {
    expect(Reflect.get(bullmqBarrel, name)).toBe(value);
  });

  it('seal-outbound-payload keeps exporting the three envelope constants it seals with', () => {
    expect([outbound.CURRENT_AAD_VERSION, outbound.CURRENT_ENVELOPE_VERSION, outbound.DIRECTION_ZCTRL_TO_HUB]).toEqual([
      1,
      1,
      'bridge_to_hub',
    ]);
  });
});

describe('SealOpenError', () => {
  it('defaults the message and every context field to null', () => {
    const error = new SealOpenError();
    expect([error.name, error.message, String(error)]).toEqual([
      'SealOpenError',
      'seal/open failed',
      'SealOpenError: seal/open failed',
    ]);
    expect([error.zoneId, error.jobId, error.direction, error.reason]).toEqual([null, null, null, null]);
    expect(Object.keys(error)).toEqual(KEYS);
    expect(JSON.stringify(error)).toBe(
      '{"zoneId":null,"jobId":null,"direction":null,"reason":null,"name":"SealOpenError"}',
    );
    expect('cause' in error).toBe(false);
    expect(error).toBeInstanceOf(Error);
  });

  it('keeps every supplied field and maps undefined to null', () => {
    const full = new SealOpenError('m', { zoneId: 'z', jobId: 'j', direction: 'hub_to_bridge', reason: 'tamper' });
    expect(JSON.stringify(full)).toBe(
      '{"zoneId":"z","jobId":"j","direction":"hub_to_bridge","reason":"tamper","name":"SealOpenError"}',
    );
    const partial = new SealOpenError('m', { zoneId: undefined, jobId: null });
    expect([partial.zoneId, partial.jobId, partial.direction, partial.reason]).toEqual([null, null, null, null]);
  });
});

describe('SealKeyUnknownError', () => {
  it.each([
    ['zone_crypto not loaded; cannot seal bridge_to_hub envelope', 'bridge_to_hub'],
    ['zone_crypto not loaded; cannot open hub_to_bridge envelope', 'hub_to_bridge'],
  ])('matches its call site: %s', (message, direction) => {
    const error = new SealKeyUnknownError(message, { direction, reason: 'key_unknown' });
    expect(error).toBeInstanceOf(SealOpenError);
    expect([error.name, error.message, error.direction, error.reason, error.zoneId, error.jobId]).toEqual([
      'SealKeyUnknownError',
      message,
      direction,
      'key_unknown',
      null,
      null,
    ]);
    expect(Object.keys(error)).toEqual(KEYS);
    expect('cause' in error).toBe(false);
  });

  it('defaults its message and keeps an explicit reason', () => {
    expect(new SealKeyUnknownError(undefined, { reason: 'key_unknown' }).message).toBe('seal key unknown');
    expect(new SealKeyUnknownError('m', { reason: 'custom' }).reason).toBe('custom');
  });
});

describe('zone-controller re-exports', () => {
  it('are the @repo/crypto classes themselves', () => {
    expect(SealOpenError).toBe(CryptoSealOpenError);
    expect(SealKeyUnknownError).toBe(CryptoSealKeyUnknownError);
  });
});
