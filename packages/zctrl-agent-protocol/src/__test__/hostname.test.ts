import { describe, expect, it } from 'vitest';
import { parseZctrlHostname, ZCTRL_HOSTNAME_PATTERN, zctrlHostname, zctrlNomadCertCommonName } from '../hostname.js';

const ZONE_ID = 'deca8b4c-2e65-4f75-96e5-67bdcdc9d79a';
const DEVICE_ID = '0b9c1f2e-3d4a-4b5c-8d6e-7f8091a2b3c4';

describe('zctrlHostname', () => {
  it('joins the last five characters of the zone and device ids', () => {
    expect(zctrlHostname(ZONE_ID, DEVICE_ID)).toBe('bridge-9d79a-2b3c4');
  });

  it('lowercases the suffixes', () => {
    expect(zctrlHostname(ZONE_ID.toUpperCase(), DEVICE_ID.toUpperCase())).toBe('bridge-9d79a-2b3c4');
  });

  it('mints a name the agent hostname gate accepts', () => {
    expect(ZCTRL_HOSTNAME_PATTERN.test(zctrlHostname(ZONE_ID, DEVICE_ID))).toBe(true);
  });
});

describe('zctrlNomadCertCommonName', () => {
  it('joins the zone and device suffixes under the zctrl- prefix, lowercased', () => {
    expect(zctrlNomadCertCommonName(ZONE_ID, DEVICE_ID)).toBe('zctrl-9d79a-2b3c4');
    expect(zctrlNomadCertCommonName(ZONE_ID.toUpperCase(), DEVICE_ID.toUpperCase())).toBe('zctrl-9d79a-2b3c4');
  });
});

describe('parseZctrlHostname', () => {
  it('round-trips a minted hostname back to the same suffixes', () => {
    expect(parseZctrlHostname(zctrlHostname(ZONE_ID, DEVICE_ID))).toEqual({
      zoneSuffix: ZONE_ID.slice(-5),
      deviceSuffix: DEVICE_ID.slice(-5),
    });
  });

  it('accepts any domain suffix after the bare name', () => {
    const bare = { zoneSuffix: '9d79a', deviceSuffix: '2b3c4' };
    expect(parseZctrlHostname('bridge-9d79a-2b3c4.example.test')).toEqual(bare);
    expect(parseZctrlHostname('bridge-9d79a-2b3c4.lab.example.test')).toEqual(bare);
  });

  it('is case-insensitive and returns lowercase suffixes', () => {
    expect(parseZctrlHostname('BRIDGE-9D79A-2B3C4.Example.Test')).toEqual({
      zoneSuffix: '9d79a',
      deviceSuffix: '2b3c4',
    });
  });

  it.each([
    'spoke',
    'spoke-1',
    'bridge-496-218-125-742',
    'bridge-9d79-2b3c4',
    'bridge-9d79a-2b3c4f',
    'bridge-9d79a-2b3cg',
    'bridge-9d79a-2b3c4.',
    'bridge-9d79a-2b3c4..example.test',
    'bridge-9d79a-2b3c4 .example.test',
    'xbridge-9d79a-2b3c4',
    'bridge-9d79a-2b3c4-extra',
    '',
  ])('returns null for %j', (hostname) => {
    expect(parseZctrlHostname(hostname)).toBeNull();
  });
});
