import { describe, expect, it } from 'vitest';

import { CORE_WIRE_SAMPLES } from '../../saga-framework/__test__/core-wire-samples.fixture';
import { enrichViaPxeSagaPayloadSchema } from '../enrich-via-pxe.schema';

const VALID = CORE_WIRE_SAMPLES.enrich_via_pxe;

describe('enrichViaPxeSagaPayloadSchema', () => {
  it('accepts the hub-shaped payload', () => {
    expect(enrichViaPxeSagaPayloadSchema.parse(VALID)).toEqual(VALID);
  });

  it('accepts a payload without live_os', () => {
    const { live_os: _omit, ...rest } = VALID;
    expect(enrichViaPxeSagaPayloadSchema.parse(rest)).toEqual(rest);
  });

  it.each(['bmc_ip', 'device_id', 'secrets', 'command', 'boot_device'])('rejects a payload missing %s', (field) => {
    const { [field]: _omit, ...rest } = VALID;
    expect(enrichViaPxeSagaPayloadSchema.safeParse(rest).success).toBe(false);
  });

  it('rejects a command other than reliable_boot', () => {
    expect(enrichViaPxeSagaPayloadSchema.safeParse({ ...VALID, command: 'power_cycle' }).success).toBe(false);
  });

  it('rejects an empty boot_device', () => {
    expect(enrichViaPxeSagaPayloadSchema.safeParse({ ...VALID, boot_device: '' }).success).toBe(false);
  });

  it('rejects an unknown key', () => {
    expect(enrichViaPxeSagaPayloadSchema.safeParse({ ...VALID, tee_enabled: false }).success).toBe(false);
  });
});
