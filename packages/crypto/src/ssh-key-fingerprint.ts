import { createHash } from 'node:crypto';

/** OpenSSH `SHA256:<unpadded base64>` fingerprint of a public key blob, as printed by `ssh-keygen -l`. */
export function sshKeyFingerprint(blob: Uint8Array): string {
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}
