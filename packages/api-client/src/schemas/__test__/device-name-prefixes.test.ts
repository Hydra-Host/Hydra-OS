import { describe, expect, it } from 'vitest';
import { DEVICE_NAME_PREFIXES, type DeviceNamePrefixRole, internalNamePrefixSchema } from '../device-name-prefixes';

const roles = Object.keys(DEVICE_NAME_PREFIXES) as DeviceNamePrefixRole[];

describe('internalNamePrefixSchema', () => {
  it.each(roles)('accepts every %s prefix and an omitted prefix', (role) => {
    for (const prefix of DEVICE_NAME_PREFIXES[role]) {
      expect(internalNamePrefixSchema(role).parse(prefix)).toBe(prefix);
    }
    expect(internalNamePrefixSchema(role).parse(undefined)).toBeUndefined();
  });

  it('rejects a prefix that belongs to another role, so a router is never named like a server', () => {
    expect(internalNamePrefixSchema('Router').safeParse('gpu').success).toBe(false);
    expect(internalNamePrefixSchema('Server').safeParse('bridge').success).toBe(false);
  });

  it('keeps softgate as the router default and offers firewall last', () => {
    expect(DEVICE_NAME_PREFIXES.Router).toEqual(['softgate', 'router', 'firewall']);
  });

  it('gives no prefix to two roles, so a name always tells which role made it', () => {
    const all = roles.flatMap((role) => DEVICE_NAME_PREFIXES[role]);
    expect(new Set(all).size).toBe(all.length);
  });
});
