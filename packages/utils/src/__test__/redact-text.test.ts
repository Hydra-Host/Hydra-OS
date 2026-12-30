import { describe, expect, it } from 'vitest';
import { maskKnownSecrets, redactSecretText } from '../redact-text';

describe('redactSecretText', () => {
  it.each([
    ['password=hunter2-marker', 'password=***'],
    ['user --name=ops --password=hunter2-marker --groups=wheel', 'user --name=ops --password=*** --groups=wheel'],
    ['luks_passphrase: "hunter2 marker"', 'luks_passphrase: ***'],
    ['BMC_PASSWORD = hunter2-marker', 'BMC_PASSWORD = ***'],
    ['export API_KEY=hunter2-marker', 'export API_KEY=***'],
    ['{"password": "hunter2-marker", "user": "ops"}', '{"password": ***, "user": "ops"}'],
    ["'db_password': 'hunter2-marker'", "'db_password': ***"],
    ['AUTHORIZATION=hunter2-marker', 'AUTHORIZATION=***'],
    ['Authorization: Bearer hunter2-marker', 'Authorization: ***'],
    ['sent header Bearer hunter2-marker', 'sent header Bearer ***'],
    ['Basic dXNlcjpwYXNz', 'Basic ***'],
    ['bearer AbCdEfGhIjKl', 'bearer ***'],
    ['curl https://ops:hunter2-marker@repo.internal/ks.cfg', 'curl https://ops:***@repo.internal/ks.cfg'],
  ])('masks %s', (text, expected) => {
    expect(redactSecretText(text)).toBe(expected);
  });

  it.each([
    'Password:',
    'passthrough=on iommu=pt',
    'Fetching http://10.0.0.1:8080/api/discovery/vmlinuz... ok',
    'basic system reached',
    'basic configuration completed',
    'Basic authentication is required',
  ])('leaves %s unchanged', (text) => {
    expect(redactSecretText(text)).toBe(text);
  });

  it('masks with the replacement the caller names', () => {
    expect(redactSecretText('apiKey=short Bearer hunter2-marker', '[REDACTED]')).toBe(
      'apiKey=[REDACTED] Bearer [REDACTED]',
    );
  });

  it('stays fast on a long unbroken line', () => {
    const text = 'a-'.repeat(100_000);
    const start = performance.now();
    expect(redactSecretText(text)).toBe(text);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe('maskKnownSecrets', () => {
  it('masks every occurrence of each needle with the replacement the caller names', () => {
    expect(maskKnownSecrets('a Top-Pw-1 b Top-Pw-1 c Other-Pw-2', ['Top-Pw-1', 'Other-Pw-2'], '[x]')).toBe(
      'a [x] b [x] c [x]',
    );
  });

  it('masks the longer of two overlapping needles whole, whatever their order', () => {
    expect(maskKnownSecrets('got Top-Pw-1-extended', ['Top-Pw-1', 'Top-Pw-1-extended'], '[x]')).toBe('got [x]');
  });

  it('reads a needle as literal text, not as a pattern', () => {
    expect(maskKnownSecrets('a.c abc a$&c', ['a.c', 'a$&c'], '$&')).toBe('$& abc $&');
  });
});
