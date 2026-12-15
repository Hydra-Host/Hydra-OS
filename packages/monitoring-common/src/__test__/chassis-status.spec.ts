import { describe, expect, it } from 'vitest';

import { CHASSIS_STATUS_MEASUREMENTS, chassisStatusPoints, parseChassisStatus } from '../chassis-status';

const REAL_OUTPUT = `System Power         : on
Power Overload       : false
Power Interlock      : inactive
Main Power Fault     : false
Power Control Fault  : false
Power Restore Policy : always-off
Last Power Event     :
Chassis Intrusion    : inactive
Front-Panel Lockout  : inactive
Drive Fault          : false
Cooling/Fan Fault    : false
Sleep Button Disable : not allowed`;

describe('parseChassisStatus', () => {
  it('keeps labels exactly as ipmitool prints them, slash included', () => {
    const fields = parseChassisStatus(REAL_OUTPUT);
    expect(fields['Cooling/Fan Fault']).toBe('false');
    expect(fields['Front-Panel Lockout']).toBe('inactive');
    expect(fields['System Power']).toBe('on');
  });

  it('splits on the first colon so a value may contain one', () => {
    expect(parseChassisStatus('Last Power Event : ac-failed : 0x1')['Last Power Event']).toBe('ac-failed : 0x1');
  });

  it('yields an empty value rather than a key holding the next field', () => {
    expect(parseChassisStatus(REAL_OUTPUT)['Last Power Event']).toBe('');
  });

  it('tolerates crlf and blank lines', () => {
    const fields = parseChassisStatus('\r\nDrive Fault : true\r\n\r\n');
    expect(fields['Drive Fault']).toBe('true');
  });
});

describe('chassisStatusPoints', () => {
  it('grades a healthy chassis as all zeroes', () => {
    const points = chassisStatusPoints(REAL_OUTPUT);
    for (const name of CHASSIS_STATUS_MEASUREMENTS) {
      expect(points[name]).toEqual([{ value: 0 }]);
    }
  });

  it('reports a raised fault flag as 1', () => {
    expect(chassisStatusPoints('Drive Fault : true')).toEqual({ drive_fault: [{ value: 1 }] });
    expect(chassisStatusPoints('Cooling/Fan Fault : true')).toEqual({ cooling_fan_fault: [{ value: 1 }] });
  });

  it('reads inactive as 0 even though inactive contains active', () => {
    expect(chassisStatusPoints('Chassis Intrusion : inactive')).toEqual({ chassis_intrusion: [{ value: 0 }] });
    expect(chassisStatusPoints('Chassis Intrusion : active')).toEqual({ chassis_intrusion: [{ value: 1 }] });
  });

  it('emits the 8 flags untagged, since the exporter gives them no dimension label', () => {
    const points = chassisStatusPoints(REAL_OUTPUT);
    for (const name of CHASSIS_STATUS_MEASUREMENTS) {
      expect(Object.keys(points[name]?.[0] ?? {})).toEqual(['value']);
    }
  });

  it('ignores chassis fields the exporter does not turn into metrics', () => {
    const points = chassisStatusPoints(REAL_OUTPUT);
    expect(Object.keys(points).sort()).toEqual([...CHASSIS_STATUS_MEASUREMENTS].sort());
  });

  it('omits a flag whose value is empty or unrecognised rather than reading it as no fault', () => {
    expect(chassisStatusPoints('Drive Fault :')).toEqual({});
    expect(chassisStatusPoints('Chassis Intrusion : unknown')).toEqual({});
  });

  it('contributes nothing when the command returned no chassis fields at all', () => {
    expect(chassisStatusPoints('Error: Unable to establish IPMI v2 / RMCP+ session')).toEqual({});
  });

  it('gives drive_fault no drive tag, unlike the per-drive redfish metrics', () => {
    expect(chassisStatusPoints('Drive Fault : true').drive_fault).toEqual([{ value: 1 }]);
  });
});
