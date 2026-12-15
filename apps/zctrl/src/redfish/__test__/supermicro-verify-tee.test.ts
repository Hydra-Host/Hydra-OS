// Pins the read-back key SupermicroVendorProfile.verifyTee uses for a setting neither the registry nor the live BIOS resolves.
import { afterEach, describe, expect, it } from 'vitest';

import { RedfishDevice } from '../vendor/base/base.js';
import { RedfishTeeHandler } from '../vendor/base/tee.js';
import { SupermicroVendorProfile } from '../vendor/supermicro/index.js';
import { SUPERMICRO_TEE_ATTRIBUTES } from '../vendor/supermicro/tee-attributes.js';

const originalTme = SUPERMICRO_TEE_ATTRIBUTES.tme;

function verifyOnEmptyBios() {
  const device = new RedfishDevice('test-job', '42', '10.0.0.1');
  return new SupermicroVendorProfile().verifyTee(new RedfishTeeHandler(device, 'test-job'));
}

afterEach(() => {
  SUPERMICRO_TEE_ATTRIBUTES.tme = originalTme;
});

describe('SupermicroVendorProfile.verifyTee unresolved settings', () => {
  it('reads an unresolved setting back as missing under its first attribute name', async () => {
    const result = await verifyOnEmptyBios();

    expect(result.ok).toBe(false);
    expect(result.missing).toContainEqual({ key: 'MemoryEncryption_TME_', expected: ['Enabled'], actual: null });
  });

  it('reads an unresolved setting with no attribute names back as missing under its setting id', async () => {
    SUPERMICRO_TEE_ATTRIBUTES.tme = { ...originalTme, names: [] };

    const result = await verifyOnEmptyBios();

    expect(result.ok).toBe(false);
    expect(result.missing).toContainEqual({ key: 'tme', expected: ['Enabled'], actual: null });
  });
});
