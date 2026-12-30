// Proves the SSH key form refuses markers and direction controls in the key name and still accepts an ordinary one.
import { describe, expect, it } from 'vitest';
import { sshKeyFormSchema } from '../ssh-key-form';

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKVkht1ZdckTEe2WZwwFgJX+cot8xSf5CAYaYqGtQKJ6';

describe('sshKeyFormSchema name', () => {
  it.each(['<b>x</b>', 'laptop/home', 'say "hi"', "it's", 'a\\b', 'a&amp;b', 'laptop\u2066'])('refuses %j', (name) => {
    expect(sshKeyFormSchema.safeParse({ name, key: KEY }).success).toBe(false);
  });

  it('trims and accepts an ordinary name', () => {
    expect(sshKeyFormSchema.parse({ name: '  work laptop v2.1  ', key: KEY }).name).toBe('work laptop v2.1');
  });
});
