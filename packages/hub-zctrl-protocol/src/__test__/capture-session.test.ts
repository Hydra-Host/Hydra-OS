import { describe, expect, it } from 'vitest';

import { captureSessionRecordSchema } from '../index.js';

const RECORD = {
  version: 1,
  sessionId: '0f9e8d7c-6b5a-4493-8271-605f4e3d2c1b',
  deviceId: '7d4f1f0e-0c4e-4d55-9b7c-1f1e2d3c4b5a',
  deviceName: 'capture-bench-01',
  systemSerial: 'S211X0001',
  systemUuid: null,
  operatorEmail: 'operator@example.test',
  organizationId: '1b2c3d4e-5f60-4718-8a9b-0c1d2e3f4a5b',
  captureSet: 'virtualization',
  wedgeRiskAccepted: false,
  startedAt: '2026-11-16T15:00:00.000Z',
};

describe('capture session record', () => {
  it('parses the record that the hub script writes', () => {
    expect(captureSessionRecordSchema.parse(RECORD)).toEqual(RECORD);
  });

  it.each([
    ['another version', { version: 2 }],
    ['a session id that is not a uuid', { sessionId: 'session-1' }],
    ['a device id that is not a uuid', { deviceId: 'capture-bench-01' }],
    ['an empty device name', { deviceName: '' }],
    ['an operator that is not an email', { operatorEmail: 'operator' }],
    ['a capture set that is not kebab-case', { captureSet: 'Virtualization Set' }],
    ['a wedge risk flag that is not a boolean', { wedgeRiskAccepted: 'yes' }],
    ['a start time that is not an ISO datetime', { startedAt: 'yesterday' }],
    ['a key it does not declare', { extra: true }],
  ])('rejects %s', (_name, override) => {
    expect(captureSessionRecordSchema.safeParse({ ...RECORD, ...override }).success).toBe(false);
  });

  it('rejects a record without the wedge risk flag', () => {
    const { wedgeRiskAccepted: _flag, ...withoutFlag } = RECORD;
    expect(captureSessionRecordSchema.safeParse(withoutFlag).success).toBe(false);
  });
});
