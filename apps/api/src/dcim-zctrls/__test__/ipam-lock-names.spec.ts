import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { gatewayLockName, prefixLockName } from '../ipam-lock-names';

// The facts writer builds the same names; its spec reads this file too, so one side cannot change alone.
const FIXTURE = join(__dirname, '../../../test/fixtures/ipam-lock-names.json');
const { prefix, gateway } = JSON.parse(readFileSync(FIXTURE, 'utf8')) as {
  prefix: Array<{ organizationId: string; name: string }>;
  gateway: Array<{ organizationId: string; vrfId: string | null; name: string }>;
};

describe('IPAM advisory-lock names against the shared fixture', () => {
  it('has entries to check', () => {
    expect(prefix.length).toBeGreaterThan(0);
    expect(gateway.some((entry) => entry.vrfId === null)).toBe(true);
    expect(gateway.some((entry) => entry.vrfId !== null)).toBe(true);
  });

  it.each(prefix)('prefix lock for $organizationId is $name', ({ organizationId, name }) => {
    expect(prefixLockName(organizationId)).toBe(name);
  });

  it.each(gateway)('gateway lock for $organizationId in vrf $vrfId is $name', ({ organizationId, vrfId, name }) => {
    expect(gatewayLockName(organizationId, vrfId)).toBe(name);
  });
});
