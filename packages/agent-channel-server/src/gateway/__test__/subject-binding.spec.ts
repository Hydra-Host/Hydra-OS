import { describe, expect, it } from 'vitest';

import { NO_BOOT_BINDING, type BootstrapSubject, type DeviceSubject, type DiscoverySubject } from '../../auth-subject';
import { peerMatches, subjectBinding } from '../subject-binding';

const binding = { bootId: 'boot-1', peerIp: '10.0.0.5', planId: 'plan-1' };

describe('subjectBinding', () => {
  it('returns NO_BOOT_BINDING for a zone controller subject and for null', () => {
    expect(subjectBinding(null)).toBe(NO_BOOT_BINDING);
    expect(subjectBinding({ kind: 'bridge', bridgeId: 'z-1', issuedAt: 1 })).toBe(NO_BOOT_BINDING);
  });

  it('copies the three fields of a device, a discovery and a bootstrap subject', () => {
    const device: DeviceSubject = { kind: 'device', deviceId: 'd', issuedAt: 1, ...binding };
    const discovery: DiscoverySubject = { kind: 'discovery', discoveryId: 'aa', issuedAt: 1, expiresAt: 2, ...binding };
    const bootstrap: BootstrapSubject = {
      kind: 'bootstrap',
      grants: 'device',
      subjectId: 'd',
      tokenHash: 'h',
      issuedAt: 1,
      expiresAt: 2,
      ...binding,
    };
    for (const subject of [device, discovery, bootstrap]) {
      expect(subjectBinding(subject)).toEqual(binding);
    }
  });
});

describe('peerMatches', () => {
  it('treats ::ffff:10.0.0.5 and 10.0.0.5 as equal', () => {
    expect(peerMatches('::ffff:10.0.0.5', '10.0.0.5')).toBe(true);
    expect(peerMatches('10.0.0.5', '::FFFF:10.0.0.5')).toBe(true);
  });

  it('differs for two addresses', () => {
    expect(peerMatches('10.0.0.5', '10.0.0.6')).toBe(false);
  });

  it('passes when the token has no address', () => {
    expect(peerMatches(null, '10.0.0.5')).toBe(true);
    expect(peerMatches(null, null)).toBe(true);
  });

  it('fails when the caller address is unknown and the token has one', () => {
    expect(peerMatches('10.0.0.5', null)).toBe(false);
  });
});
