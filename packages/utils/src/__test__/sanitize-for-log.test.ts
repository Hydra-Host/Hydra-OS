import { describe, expect, it } from 'vitest';

import { sanitizeForLog } from '../sanitize-for-log';

describe('sanitizeForLog', () => {
  it('strips C0 control characters and DEL', () => {
    expect(sanitizeForLog('hello\x00world\x7f')).toBe('helloworld');
  });

  it('strips NEL and Unicode line separators', () => {
    expect(sanitizeForLog('a\u0085b\u2028c\u2029d')).toBe('abcd');
  });

  it('strips CR and LF so a value cannot start a forged log line', () => {
    expect(sanitizeForLog('key\r\nDeployment key revoked id=x')).toBe('keyDeployment key revoked id=x');
  });

  it('strips ANSI escapes', () => {
    expect(sanitizeForLog('\x1b[31mred\x1b[0m')).toBe('[31mred[0m');
  });

  it('strips C1 controls', () => {
    expect(sanitizeForLog('a\x9bb\x80c')).toBe('abc');
  });

  it('masks each unsafe character with the replacement', () => {
    expect(sanitizeForLog('a\x1bb\u2028c', '_')).toBe('a_b_c');
  });

  it('leaves ordinary text unchanged', () => {
    expect(sanitizeForLog('NVIDIA H100')).toBe('NVIDIA H100');
  });
});
