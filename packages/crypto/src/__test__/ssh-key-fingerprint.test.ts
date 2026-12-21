import { Buffer } from 'node:buffer';

import { describe, expect, it } from 'vitest';

import { sshKeyFingerprint } from '../ssh-key-fingerprint';

const KEYS: [string, string, string][] = [
  [
    'ed25519',
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKVkht1ZdckTEe2WZwwFgJX+cot8xSf5CAYaYqGtQKJ6',
    'SHA256:TCzqHyUTYIf0YZCdq/F9k8JPYKElvkd39ZBWhP5mEAo',
  ],
  [
    'rsa',
    'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQDTVCjsmjg+UnNJqs8YIkkNAJ71PQLtSvX1G9gMM2xsMfStWOqy6aAnqi4LnPoaWdGe3fZ9hNGuEb7+1URcmR4Ei9rnN7tsXVuuUUY3Odn0Q0qk3SmcGgB7/BCRzt/SMfKUs56eoi2fNWsMmE6BaeXT1NWaW9rHfN3qeUMfVrjKWtQxgtV2cmGZblbC3vUoYuzLFwWLSvmfgw8b4uQNss6QbPSVLZMIimEgClhBBote+pHCOh1RIJsMwEvkUj8fQIqFzgL48x0Xl0mdkeZgbyNix5OnOSr0KVfVKhPSmH5kfbeP0A8yqNs8ZYjwytR149JVFWF1sqD0C56gMcOLw2L/',
    'SHA256:aeL9crp+6yty3hfWs/JzcnEcVMXjjDokWCGo2XlWnhk',
  ],
  [
    'ecdsa-sha2-nistp256',
    'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBL3EUCZt7l876ee9C5K0pPnlSvcc0ZC1BCd1vlRDIMHWTvrJJhMeoNCN4lQsyI9TceMIsIZvANrsgFv5GGArlCc=',
    'SHA256:n1otMcHCErs3nlWhl4AIxDE2oQDoCXSTOvRB8TneF/c',
  ],
  [
    'sk-ssh-ed25519@openssh.com',
    'sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAAAAIKVkht1ZdckTEe2WZwwFgJX+cot8xSf5CAYaYqGtQKJ6AAAABHNzaDo=',
    'SHA256:i7I0AdoiIJNP709tD0KkTi7Ulhv8BtpY1bGoHRwhKyY',
  ],
];

describe('sshKeyFingerprint', () => {
  it.each(KEYS)('matches the ssh-keygen fingerprint of a %s key', (_type, line, fingerprint) => {
    const blob = Buffer.from(line.split(' ')[1] ?? '', 'base64');
    expect(sshKeyFingerprint(blob)).toBe(fingerprint);
  });

  it('strips base64 padding', () => {
    expect(sshKeyFingerprint(new Uint8Array([1, 2, 3]))).toBe('SHA256:A5BYxvLAy0ksUzsKTRTvd8wPeKvMztUofYShogEc+4E');
  });
});
