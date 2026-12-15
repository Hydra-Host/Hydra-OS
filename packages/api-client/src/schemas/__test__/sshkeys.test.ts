import { describe, expect, it } from 'vitest';
import { CreateSshKeyRequestSchema } from '../sshkeys';

describe('CreateSshKeyRequestSchema', () => {
  it('trims the key name', () => {
    expect(CreateSshKeyRequestSchema.parse({ name: ' Work laptop ', key: 'ssh-ed25519 AAAA' }).name).toBe(
      'Work laptop',
    );
  });

  it.each(['', '   '])('rejects a key name of %j', (name) => {
    expect(CreateSshKeyRequestSchema.safeParse({ name, key: 'ssh-ed25519 AAAA' }).error?.issues[0]?.message).toBe(
      'Name is required',
    );
  });
});
