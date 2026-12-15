// Proves isIpv4 and isValidIpv4Cidr are drop-in replacements for node:net isIPv4 and the retired
// isValidHostMaskCidr copies: pinned cases plus a fixed-seed fuzz against a node:net reference.
import { isIPv4 } from 'node:net';

import { describe, expect, it } from 'vitest';

import { isIpv4, isValidIpv4Cidr } from '..';

function nodeHostMaskCidr(value: string): boolean {
  const slash = value.indexOf('/');
  if (slash === -1) return false;
  const host = value.slice(0, slash);
  const mask = value.slice(slash + 1);
  if (!isIPv4(host)) return false;
  if (!/^\d{1,2}$/.test(mask)) return false;
  return Number(mask) <= 32;
}

function fuzzInputs(count: number, seed: number): { host: string; cidr: string }[] {
  let state = seed;
  const random = () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
  const pick = (items: readonly string[]): string => items[Math.floor(random() * items.length)] ?? '';
  const octets = ['0', '1', '9', '10', '99', '100', '199', '200', '249', '250', '255', '256', '00', '01', '010'];
  const odd = ['1e1', '0x1', ' 1', '1 ', '+1', '-1', '', '٣', '１'];
  const octet = () => pick(random() < 0.85 ? octets : odd);
  const masks = ['0', '8', '24', '32', '33', '64', '', '00', '08', '1e1', ' 24', '24 ', '+8', '-1', '3.5', '٣', '100'];
  const inputs: { host: string; cidr: string }[] = [];
  for (let i = 0; i < count; i++) {
    const separator = random() < 0.95 ? '.' : pick([',', ':', '..']);
    const host = Array.from({ length: 3 + Math.floor(random() * 3) }, octet).join(separator);
    let cidr = host;
    if (random() < 0.9) cidr += `/${pick(masks)}`;
    if (random() < 0.03) cidr += '/8';
    inputs.push({ host, cidr });
  }
  return inputs;
}

describe('isValidIpv4Cidr as the host/mask CIDR check', () => {
  it.each([
    ['10.0.1.1/24', true],
    ['10.0.1.0/24', true],
    ['10.0.1.255/24', true],
    ['0.0.0.0/0', true],
    ['10.0.1.1/0', true],
    ['10.0.1.1/32', true],
    ['10.0.1.1/8', true],
    ['10.0.1.1/08', true],
    ['10.0.1.1/33', false],
    ['10.0.1.1/024', false],
    ['10.0.1.1/-1', false],
    ['10.0.1.1/+8', false],
    ['10.0.1.1/ 24', false],
    ['10.0.1.1/', false],
    ['10.0.1.1', false],
    ['10.0.1.1/24/1', false],
    ['10.0.1.256/24', false],
    ['010.0.1.1/24', false],
    [' 10.0.1.1/24', false],
    ['10.0.1/24', false],
    ['::1/128', false],
    ['2001:db8::1/64', false],
    ['/24', false],
    ['', false],
  ])('%j -> %s', (value, expected) => {
    expect(isValidIpv4Cidr(value)).toBe(expected);
    expect(nodeHostMaskCidr(value)).toBe(expected);
  });
});

describe('node:net parity', () => {
  it('matches isIPv4 and the node-based host/mask check on a fixed-seed fuzz', () => {
    let validHosts = 0;
    let validCidrs = 0;
    for (const { host, cidr } of fuzzInputs(50_000, 4_191)) {
      expect(isIpv4(host), host).toBe(isIPv4(host));
      expect(isValidIpv4Cidr(cidr), cidr).toBe(nodeHostMaskCidr(cidr));
      if (isIPv4(host)) validHosts++;
      if (nodeHostMaskCidr(cidr)) validCidrs++;
    }
    expect(validHosts).toBeGreaterThan(1_000);
    expect(validCidrs).toBeGreaterThan(500);
  });
});
