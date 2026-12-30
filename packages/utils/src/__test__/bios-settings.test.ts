import { describe, expect, it } from 'vitest';

import { BIOS_REFUSAL_REASONS } from '../bios-settings';

describe('BIOS_REFUSAL_REASONS', () => {
  it('keeps its members in append-only order', () => {
    expect(BIOS_REFUSAL_REASONS).toEqual([
      'readOnly',
      'dependent',
      'valueRejected',
      'notWritable',
      'jobQueueBusy',
      'commitUnsupported',
      'unsupportedPlatform',
      'registryRequired',
    ]);
  });

  it('holds no duplicate member', () => {
    expect(new Set(BIOS_REFUSAL_REASONS).size).toBe(BIOS_REFUSAL_REASONS.length);
  });
});
