import { Buffer } from 'node:buffer';
import { createHmac } from 'node:crypto';

import { sealWithEphemeral, type SealedEnvelope } from './auth-dh';

const EPHEMERAL_LABEL = Buffer.from('hydraos-deterministic-seal-eph-v1', 'utf8');

function lengthPrefix(value: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(value.length);
  return length;
}

/** Like `seal`, but the ephemeral key is an HMAC of sender key, recipient, AAD and plaintext (equal inputs, equal envelope;
 * any differing input, a distinct nonce source). */
export function sealDeterministic(
  senderPriv: Buffer,
  recipientPub: Buffer,
  plaintext: Buffer,
  aad: Buffer,
): SealedEnvelope {
  const ephPriv = createHmac('sha256', senderPriv)
    .update(EPHEMERAL_LABEL)
    .update(lengthPrefix(recipientPub))
    .update(recipientPub)
    .update(lengthPrefix(aad))
    .update(aad)
    .update(plaintext)
    .digest();
  return sealWithEphemeral(ephPriv, senderPriv, recipientPub, plaintext, aad);
}
