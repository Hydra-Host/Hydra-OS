import { describe, expect, it } from 'vitest';

import { echoForLog, sanitizeForLog } from '../sanitize-for-log';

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

describe('echoForLog', () => {
  it('echoes no C0, C1 or DEL character of a refused value', () => {
    expect(echoForLog('ttyS1\u009b2J\u007fboot\u2028')).toBe('"ttyS12Jboot"');
  });

  it('truncates the echo of a long value', () => {
    expect(echoForLog('x'.repeat(200))).toHaveLength(64);
  });
});
