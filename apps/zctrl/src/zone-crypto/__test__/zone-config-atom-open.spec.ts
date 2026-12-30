import { derivePublicKey, seal, zoneConfigAtomAad } from '@repo/crypto';
import { Buffer } from 'node:buffer';
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { openZoneConfigAtom, type SealedZoneConfigAtom } from '../zone-config-atom-open';
import type { ZoneCryptoSnapshot } from '../zone-crypto.service';

function genPriv(): Buffer {
  return Buffer.from(generateKeyPairSync('x25519').privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32));
}

const hubPriv = genPriv();
const zonePriv = genPriv();
const snapshot: ZoneCryptoSnapshot = {
  zonePriv,
  zonePub: derivePublicKey(zonePriv),
  hubPub: derivePublicKey(hubPriv),
  zctrlLocalRoot: Buffer.alloc(32, 6),
  enrolledAt: 1,
};

const BINDING = { zoneId: 'zone-1', atomKey: 'prefix:p1:config:dhcp' };

function sealed(overrides: { zoneId?: string; atomKey?: string; keyGen?: number } = {}): SealedZoneConfigAtom {
  const keyGen = overrides.keyGen ?? 1;
  const out = seal(
    hubPriv,
    snapshot.zonePub,
    Buffer.from('payload', 'utf8'),
    zoneConfigAtomAad({
      zoneId: overrides.zoneId ?? BINDING.zoneId,
      zoneKeyId: 'enrollment-1',
      keyGen,
      atomKey: overrides.atomKey ?? BINDING.atomKey,
    }),
  );
  return {
    zoneKeyId: 'enrollment-1',
    keyGen,
    ephPub: out.ephPub.toString('base64'),
    ciphertext: out.ciphertext.toString('base64'),
    tag: out.tag.toString('base64'),
  };
}

describe('openZoneConfigAtom', () => {
  it('opens a record sealed for its own key and zone', () => {
    expect(openZoneConfigAtom(snapshot, sealed(), BINDING).toString('utf8')).toBe('payload');
  });

  it('fails for a record sealed for another key', () => {
    expect(() => openZoneConfigAtom(snapshot, sealed({ atomKey: 'prefix:p2:config:dhcp' }), BINDING)).toThrow();
  });

  it('fails for a record sealed for another zone', () => {
    expect(() => openZoneConfigAtom(snapshot, sealed({ zoneId: 'zone-2' }), BINDING)).toThrow();
  });

  it('fails when the record names another generation than the one it was sealed under', () => {
    expect(() => openZoneConfigAtom(snapshot, { ...sealed(), keyGen: 2 }, BINDING)).toThrow();
  });

  it('fails when a zone key other than the sealing target opens it', () => {
    const other = { ...snapshot, zonePriv: genPriv() };
    expect(() => openZoneConfigAtom(other, sealed(), BINDING)).toThrow();
  });
});
