// Pins parseClientHostname around the flags byte, canonical label-length reads and leftmost-label splits.
import { describe, expect, it } from 'vitest';

import { OPT_FQDN, OPT_HOSTNAME } from '../dhcp-options.js';
import { parseClientHostname } from '../hostname.js';
import { request } from './test-factories.js';

function fqdn(flags: number, body: Buffer) {
  return request(1, { options: new Map([[OPT_FQDN, Buffer.concat([Buffer.from([flags, 0, 0]), body])]]) });
}

function hostname(text: string) {
  return request(1, { options: new Map([[OPT_HOSTNAME, Buffer.from(text, 'latin1')]]) });
}

describe('parseClientHostname strict reads', () => {
  it('reads the E bit from the first flags byte only', () => {
    const canonical = Buffer.from([4, 0x68, 0x6f, 0x73, 0x74, 0]);
    expect(parseClientHostname(fqdn(0xff, canonical))).toBe('host');
    expect(parseClientHostname(fqdn(0xfb, Buffer.from('ascii-name.lan', 'ascii')))).toBe('ascii-name');
    expect(parseClientHostname(fqdn(0x00, canonical))).toBeNull();
  });

  it('takes the leftmost label of an E-clear opt-81 name', () => {
    expect(parseClientHostname(fqdn(0x00, Buffer.from('a.b.c', 'ascii')))).toBe('a');
    expect(parseClientHostname(fqdn(0x00, Buffer.from('.lan', 'ascii')))).toBeNull();
    expect(parseClientHostname(fqdn(0x00, Buffer.from('nodot', 'ascii')))).toBe('nodot');
  });

  it('walks canonical label lengths to the end of the option', () => {
    expect(parseClientHostname(fqdn(0x04, Buffer.from([0])))).toBeNull();
    expect(parseClientHostname(fqdn(0x04, Buffer.from([2, 0x61, 0x62, 1, 0x63])))).toBe('ab');
    expect(parseClientHostname(fqdn(0x04, Buffer.from([1, 0x61, 64, ...Buffer.alloc(64, 0x62), 0])))).toBeNull();
    expect(parseClientHostname(fqdn(0x04, Buffer.from([1, 0x61, 3, 0x62, 0x63])))).toBeNull();
    expect(parseClientHostname(fqdn(0x04, Buffer.from([3, 0x61, 0x2e, 0x62, 0])))).toBe('a');
  });

  it('takes the leftmost label of an opt-12 name', () => {
    expect(parseClientHostname(hostname('HOST_1.lan\0'))).toBe('host-1');
    expect(parseClientHostname(hostname('host..x'))).toBe('host');
    expect(parseClientHostname(hostname('.host'))).toBeNull();
    expect(parseClientHostname(hostname('é.x'))).toBeNull();
    expect(parseClientHostname(hostname('single'))).toBe('single');
  });
});
