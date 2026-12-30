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

  it.each([
    ['<b>x</b>', 'SSH key name contains characters that are not allowed: < > /'],
    ['say "hi"', 'SSH key name contains characters that are not allowed: "'],
    ["it's", "SSH key name contains characters that are not allowed: '"],
    ['a/b', 'SSH key name contains characters that are not allowed: /'],
    ['a\\b', 'SSH key name contains characters that are not allowed: \\'],
    ['a&amp;b', 'SSH key name contains characters that are not allowed: &amp;'],
    ['a\u2066b', 'SSH key name contains characters that are not allowed: U+2066'],
  ])('rejects the key name %j', (name, message) => {
    const result = CreateSshKeyRequestSchema.safeParse({ name, key: 'ssh-ed25519 AAAA' });
    expect(result.error?.issues.map((issue) => issue.message)).toEqual([message]);
  });

  it('keeps accepting an ordinary key name with spaces, dots and dashes', () => {
    expect(CreateSshKeyRequestSchema.parse({ name: 'work-laptop v2.1 (home)', key: 'ssh-ed25519 AAAA' }).name).toBe(
      'work-laptop v2.1 (home)',
    );
  });
});
