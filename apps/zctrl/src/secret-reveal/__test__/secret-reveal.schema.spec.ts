import { describe, expect, it } from 'vitest';

import { CORE_WIRE_SAMPLES } from '../../saga-framework/__test__/core-wire-samples.fixture';
import { secretRevealSagaPayloadSchema } from '../secret-reveal.schema';

const VALID = CORE_WIRE_SAMPLES.secret_reveal;

describe('secretRevealSagaPayloadSchema', () => {
  it('accepts the hub-shaped payload', () => {
    expect(secretRevealSagaPayloadSchema.parse(VALID)).toEqual(VALID);
  });

  it.each(['request_id', 'device_id', 'secret'])('rejects a payload missing %s', (field) => {
    const { [field]: _omit, ...rest } = VALID;
    expect(secretRevealSagaPayloadSchema.safeParse(rest).success).toBe(false);
  });

  it('rejects a secret that is not a forwarded secret envelope', () => {
    expect(secretRevealSagaPayloadSchema.safeParse({ ...VALID, secret: { ciphertext: 'only' } }).success).toBe(false);
  });

  it('rejects an unknown key', () => {
    expect(secretRevealSagaPayloadSchema.safeParse({ ...VALID, bmc_ip: '10.0.0.1' }).success).toBe(false);
  });
});
