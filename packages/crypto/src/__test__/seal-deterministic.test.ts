import { Buffer } from 'node:buffer';
import { generateKeyPairSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { derivePublicKey, open } from '../auth-dh';
import { SealOpenError } from '../errors';
import { rawPub } from '../keys';
import { sealDeterministic } from '../seal-deterministic';

function keypair() {
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  const raw = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  return { priv: Buffer.from(raw), pub: rawPub(publicKey) };
}

const sender = keypair();
const recipient = keypair();
const plaintext = Buffer.from('{"mode":"AUTHORITATIVE"}', 'utf8');
const aad = Buffer.from('aad-1', 'utf8');

describe('sealDeterministic', () => {
  it('gives a byte-equal envelope for equal inputs', () => {
    const a = sealDeterministic(sender.priv, recipient.pub, plaintext, aad);
    const b = sealDeterministic(sender.priv, recipient.pub, plaintext, aad);
    expect(a.ephPub.equals(b.ephPub)).toBe(true);
    expect(a.ciphertext.equals(b.ciphertext)).toBe(true);
    expect(a.tag.equals(b.tag)).toBe(true);
  });

  it('opens with the recipient key under the same associated data', () => {
    const sealed = sealDeterministic(sender.priv, recipient.pub, plaintext, aad);
    const opened = open(recipient.priv, derivePublicKey(sender.priv), sealed.ephPub, sealed.ciphertext, sealed.tag, aad);
    expect(opened.equals(plaintext)).toBe(true);
  });

  it('does not open under different associated data', () => {
    const sealed = sealDeterministic(sender.priv, recipient.pub, plaintext, aad);
    expect(() =>
      open(
        recipient.priv,
        derivePublicKey(sender.priv),
        sealed.ephPub,
        sealed.ciphertext,
        sealed.tag,
        Buffer.from('aad-2'),
      ),
    ).toThrow();
  });

  it.each([
    ['plaintext', () => sealDeterministic(sender.priv, recipient.pub, Buffer.from('other'), aad)],
    ['associated data', () => sealDeterministic(sender.priv, recipient.pub, plaintext, Buffer.from('aad-2'))],
    ['recipient', () => sealDeterministic(sender.priv, keypair().pub, plaintext, aad)],
    ['sender', () => sealDeterministic(keypair().priv, recipient.pub, plaintext, aad)],
  ])('uses a distinct ephemeral key when the %s differs', (_name, variant) => {
    const base = sealDeterministic(sender.priv, recipient.pub, plaintext, aad);
    expect(variant().ephPub.equals(base.ephPub)).toBe(false);
  });

  it('frames the associated data and the plaintext so a shifted boundary gives a distinct ephemeral key', () => {
    const first = sealDeterministic(sender.priv, recipient.pub, Buffer.from('yz'), Buffer.from('x'));
    const second = sealDeterministic(sender.priv, recipient.pub, Buffer.from('z'), Buffer.from('xy'));
    expect(first.ephPub.equals(second.ephPub)).toBe(false);
  });
});

describe('sealDeterministic - fixed vector', () => {
  const fixedSender = Buffer.alloc(32, 0x11);
  const fixedRecipientPub = Buffer.from('0faa684ed28867b97f4a6a2dee5df8ce974e76b7018e3f22a1c4cf2678570f20', 'hex');
  const fixedPlaintext = Buffer.from('{"mode":"AUTHORITATIVE"}', 'utf8');

  it('reproduces the pinned envelope bytes', () => {
    const sealed = sealDeterministic(fixedSender, fixedRecipientPub, fixedPlaintext, Buffer.from('aad-1', 'utf8'));
    expect(sealed.ephPub.toString('hex')).toBe('d4e6a7592b7506f2cf910c47451a9bfa2d07795dbf4ef1e30b3d1714ed1c173f');
    expect(sealed.ciphertext.toString('hex')).toBe('1e0836de40f66e8fa553a20df0fb42cea04861d4c1732a27');
    expect(sealed.tag.toString('hex')).toBe('ada34c6bc4ad15374923a4f9b167988e');
  });

  it('rejects a short sender key and a short recipient public key', () => {
    expect(() => sealDeterministic(Buffer.alloc(8), fixedRecipientPub, fixedPlaintext, aad)).toThrow(SealOpenError);
    expect(() => sealDeterministic(fixedSender, Buffer.alloc(8), fixedPlaintext, aad)).toThrow(
      /malformed seal input/,
    );
  });
});
