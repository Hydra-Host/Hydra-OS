import { describe, expect, it } from 'vitest';
import { redactUrlsInText } from '../redact-url';

describe('redactUrlsInText', () => {
  it.each([
    ['https://u:p@h.example/b', 'https://***@h.example/b'],
    ['https://:p@h.example/b', 'https://***@h.example/b'],
    ['https://u:ab@at@h.example/b', 'https://***@h.example/b'],
    ['https://h.example/b?sv=1&sig=S&arch=x64', 'https://h.example/b?sv=1&sig=***&arch=x64'],
    ['https://h.example/b?pwd=S&X-Amz-Signature=T', 'https://h.example/b?pwd=***&X-Amz-Signature=***'],
    ['fetching https://u:p@h.example/b now', 'fetching https://***@h.example/b now'],
  ])('masks %s', (text, expected) => {
    expect(redactUrlsInText(text)).toBe(expected);
  });

  it('leaves a url without credentials unchanged', () => {
    const url = 'https://h.example/boot.ipxe?arch=x64&sv=1';
    expect(redactUrlsInText(url)).toBe(url);
  });

  it.each([
    ['a run of separators', `https://h/x?${'?'.repeat(64_000)}`],
    ['separated names without values', `https://h/x?${'a?'.repeat(32_000)}`],
    ['a long unbroken run', 'a'.repeat(64_000)],
  ])('scans %s in linear time', (_name, text) => {
    const started = performance.now();
    redactUrlsInText(text);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
