import { describe, expect, it } from 'vitest';

import { isAcceleratorMember, isHostSystemPath, selectHostSystemPath } from '../host-system';

const HOST = '/redfish/v1/Systems/1';

describe('isHostSystemPath', () => {
  it.each([HOST, `${HOST}/`, '/redfish/v1/Systems/System.Embedded.1', '/redfish/v1/Systems/Self'])(
    'reads %s as the host',
    (path) => {
      expect(isHostSystemPath(path)).toBe(true);
    },
  );

  it.each(['HGX_Baseboard_0', 'HGX_Baseboard_0/', 'UBB', 'OAM_3', 'NVSWITCH_1', 'CX7_FPGA'])(
    'reads %s as an accelerator',
    (member) => {
      expect(isHostSystemPath(`/redfish/v1/Systems/${member}`)).toBe(false);
    },
  );
});

describe('isAcceleratorMember', () => {
  it.each([
    ['OAM_0', true],
    ['RETIMER_2', true],
    ['BMC_0', false],
    ['System.Embedded.1', false],
  ])('answers for the bare Chassis id %s', (id, accelerator) => {
    expect(isAcceleratorMember(id)).toBe(accelerator);
  });
});

describe('selectHostSystemPath', () => {
  it('skips an accelerator that is listed before the host', () => {
    expect(selectHostSystemPath(['/redfish/v1/Systems/HGX_Baseboard_0', HOST])).toBe(HOST);
  });

  it('answers the first member when no member is a host', () => {
    expect(selectHostSystemPath(['/redfish/v1/Systems/UBB', '/redfish/v1/Systems/OAM_0'])).toBe(
      '/redfish/v1/Systems/UBB',
    );
  });

  it('answers null for an empty collection', () => {
    expect(selectHostSystemPath([])).toBeNull();
  });
});
