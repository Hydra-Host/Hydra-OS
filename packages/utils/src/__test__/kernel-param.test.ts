import { describe, expect, it } from 'vitest';
import { assertKernelParam, isKernelParam, KERNEL_PARAM_MAX_LENGTH } from '../kernel-param';

describe('isKernelParam', () => {
  it.each(['pci=noats', 'pci=realloc=off', 'nomodeset', 'intel_iommu=on', 'console=ttyS1,115200n8', 'rd.driver.blacklist=nouveau'])(
    'accepts the kernel word %s',
    (param) => {
      expect(isKernelParam(param)).toBe(true);
    },
  );

  // the value lands on an ipxe kernel line, where a space starts another word and ${} or a newline rewrites the script
  it.each(['pci=noats quiet', 'init=${net0/ip}', 'pci=noats\nchain http://evil', 'a="b"', '=off', '', 'a;b', 'a||b', 'x#y', 'a:b=c', 'a/b=c'])(
    'refuses %j, which would add or rewrite boot script text',
    (param) => {
      expect(isKernelParam(param)).toBe(false);
    },
  );

  it('accepts a word at the length cap, and refuses one past it and a non-string', () => {
    expect(isKernelParam('a'.repeat(KERNEL_PARAM_MAX_LENGTH))).toBe(true);
    expect(isKernelParam(`a=${'b'.repeat(KERNEL_PARAM_MAX_LENGTH)}`)).toBe(false);
    expect(isKernelParam(null)).toBe(false);
  });
});

describe('assertKernelParam', () => {
  it('returns an allowed word and throws on a refused one', () => {
    expect(assertKernelParam('pci=noats')).toBe('pci=noats');
    expect(() => assertKernelParam('pci=noats quiet')).toThrow(/outside the allowed pattern/);
  });
});
