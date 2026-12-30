import { open, zoneConfigAtomAad } from '@repo/crypto';
import { Buffer } from 'node:buffer';

import type { SealedZoneConfigAtom } from './sealed-zone-config-atom.schema';
import type { ZoneCryptoSnapshot } from './zone-crypto.service';

export type { SealedZoneConfigAtom };

/** `zoneId` is this zone controller's own configured zone and `atomKey` the unprefixed key the record was read from; neither comes from the record, so a record copied from another key or zone does not open. */
export function openZoneConfigAtom(
  snapshot: ZoneCryptoSnapshot,
  sealed: SealedZoneConfigAtom,
  binding: { zoneId: string; atomKey: string },
): Buffer {
  return open(
    snapshot.zonePriv,
    snapshot.hubPub,
    Buffer.from(sealed.ephPub, 'base64'),
    Buffer.from(sealed.ciphertext, 'base64'),
    Buffer.from(sealed.tag, 'base64'),
    zoneConfigAtomAad({
      zoneId: binding.zoneId,
      zoneKeyId: sealed.zoneKeyId,
      keyGen: sealed.keyGen,
      atomKey: binding.atomKey,
    }),
  );
}
