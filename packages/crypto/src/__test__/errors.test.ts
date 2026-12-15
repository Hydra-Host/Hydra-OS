// The shared seal error classes: the superset of the zone-controller and hub classes they replace.
import { describe, expect, it } from 'vitest';

import { REASON_KEY_UNKNOWN } from '../envelope';
import { SealKeyUnknownError, SealOpenError } from '../errors';

describe('SealOpenError', () => {
  it('defaults the message and every context field to null', () => {
    const error = new SealOpenError();
    expect([error.name, error.message]).toEqual(['SealOpenError', 'seal/open failed']);
    expect([error.zoneId, error.jobId, error.direction, error.reason]).toEqual([null, null, null, null]);
    expect(Object.keys(error)).toEqual(['zoneId', 'jobId', 'direction', 'reason', 'name']);
    expect('cause' in error).toBe(false);
  });

  it('keeps supplied fields and maps undefined to null', () => {
    const error = new SealOpenError('m', {
      zoneId: 'z',
      jobId: undefined,
      direction: 'bridge_to_hub',
      reason: 'tamper',
    });
    expect([error.zoneId, error.jobId, error.direction, error.reason]).toEqual(['z', null, 'bridge_to_hub', 'tamper']);
  });

  it('carries a cause when one is given', () => {
    const cause = new Error('inner');
    const error = new SealOpenError('m', {}, { cause });
    expect(error.cause).toBe(cause);
  });
});

describe('SealKeyUnknownError', () => {
  it('is a SealOpenError with its own name and default message', () => {
    const error = new SealKeyUnknownError();
    expect(error).toBeInstanceOf(SealOpenError);
    expect([error.name, error.message]).toEqual(['SealKeyUnknownError', 'seal key unknown']);
  });

  it('defaults the reason to key_unknown', () => {
    expect(new SealKeyUnknownError('m', { zoneId: 'z' }).reason).toBe(REASON_KEY_UNKNOWN);
    expect(new SealKeyUnknownError('m', { reason: null }).reason).toBe(REASON_KEY_UNKNOWN);
  });

  it('keeps an explicitly supplied reason', () => {
    expect(new SealKeyUnknownError('m', { reason: 'hub_key_retired' }).reason).toBe('hub_key_retired');
  });

  it('carries a cause when one is given', () => {
    const cause = new Error('inner');
    expect(new SealKeyUnknownError('m', {}, { cause }).cause).toBe(cause);
  });
});
