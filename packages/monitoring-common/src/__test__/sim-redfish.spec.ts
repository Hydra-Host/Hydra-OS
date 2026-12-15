// The zone controller and telegraf-manager both read the simulated-BMC env through these helpers.
import { describe, expect, it } from 'vitest';

import { z } from 'zod';
import { isSimulatedBmc, simRedfishConfigFrom, simRedfishEnvShape, simRedfishOrigin } from '../sim-redfish';

const parse = (env: Record<string, string>) => simRedfishConfigFrom(z.object(simRedfishEnvShape).parse(env));

describe('simRedfishConfigFrom', () => {
  it('is off with the default port when nothing is set', () => {
    expect(parse({})).toEqual({ enabled: false, cidr: null, port: 8443 });
  });

  it('reads LOCAL_SIMULATION_ENABLED case-insensitively and keeps the cidr as given', () => {
    expect(parse({ LOCAL_SIMULATION_ENABLED: 'TRUE', SIM_BMC_CIDR: '192.168.105.0/24' })).toEqual({
      enabled: true,
      cidr: '192.168.105.0/24',
      port: 8443,
    });
  });

  it('accepts the PEP-515 underscore ports the zone controller accepts', () => {
    expect(parse({ SIM_REDFISH_PORT: '18_443' }).port).toBe(18443);
  });

  it('rejects a port that is not an integer', () => {
    expect(() => parse({ SIM_REDFISH_PORT: '84x3' })).toThrow();
  });

  it.each(['0', '-1', '65536', '84430', '1_000_000'])('rejects the out-of-range port %s', (port) => {
    expect(() => parse({ SIM_REDFISH_PORT: port })).toThrow(RangeError);
  });

  it.each(['1', '65535'])('accepts the edge port %s', (port) => {
    expect(parse({ SIM_REDFISH_PORT: port }).port).toBe(Number(port));
  });

  it.each(['', '   '])('reads an empty SIM_BMC_CIDR %j as unset', (cidr) => {
    expect(parse({ LOCAL_SIMULATION_ENABLED: 'true', SIM_BMC_CIDR: cidr }).cidr).toBeNull();
  });

  it('trims the cidr it keeps', () => {
    expect(parse({ SIM_BMC_CIDR: ' 10.0.0.0/24 ' }).cidr).toBe('10.0.0.0/24');
  });
});

describe('simRedfishOrigin', () => {
  const sim = { enabled: true, cidr: '10.0.0.0/24', port: 18443 };

  it('sends a BMC inside the cidr to the simulator over http', () => {
    expect(simRedfishOrigin('10.0.0.5', sim)).toBe('http://10.0.0.5:18443');
  });

  it('keeps the real coordinates for a BMC outside the cidr', () => {
    expect(simRedfishOrigin('10.0.1.5', sim)).toBeUndefined();
  });

  it('simulates every BMC when the cidr is unset', () => {
    expect(simRedfishOrigin('172.16.0.9', { ...sim, cidr: null })).toBe('http://172.16.0.9:18443');
  });

  it('simulates nothing while simulation is off', () => {
    expect(isSimulatedBmc('10.0.0.5', { ...sim, enabled: false })).toBe(false);
    expect(isSimulatedBmc('10.0.0.5', { enabled: false, cidr: null, port: 8443 })).toBe(false);
  });

  it('keeps the real coordinates for every BMC when the cidr is malformed', () => {
    expect(simRedfishOrigin('10.0.0.5', { ...sim, cidr: 'not-a-cidr' })).toBeUndefined();
  });
});
