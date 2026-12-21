import { describe, expect, it } from 'vitest';

import { CORE_SAGA_NAMES, isCoreSagaName } from '../saga-names.js';

describe('CORE_SAGA_NAMES', () => {
  it('lists every core saga the zone controller registers, sorted and unique', () => {
    expect([...CORE_SAGA_NAMES]).toEqual([
      'agent_revoke',
      'bmc_reset',
      'commission',
      'deprovision',
      'device_health_check',
      'enrich_via_pxe',
      'gpu_validation',
      'inventory_collection',
      'network_scan',
      'power_off',
      'power_on',
      'power_status',
      'provision',
      'reboot',
      'redfish',
      'secret_reveal',
      'sol',
      'sync',
    ]);
    expect(new Set(CORE_SAGA_NAMES).size).toBe(CORE_SAGA_NAMES.length);
  });

  it.each([...CORE_SAGA_NAMES])('accepts the core saga %s', (name) => {
    expect(isCoreSagaName(name)).toBe(true);
  });

  it.each(['ipxe_build', 'plugin:ufm:ib_partition_apply', 'Provision', ''])('rejects %j', (name) => {
    expect(isCoreSagaName(name)).toBe(false);
  });
});
