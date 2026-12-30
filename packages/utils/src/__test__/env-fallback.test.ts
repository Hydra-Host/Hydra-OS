import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type EnvFallback = typeof import('../env-fallback.js').envFallback;

let envFallback: EnvFallback;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  vi.resetModules();
  ({ envFallback } = await import('../env-fallback.js'));
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  warn.mockRestore();
});

describe('envFallback', () => {
  it('reads the new name', () => {
    expect(envFallback('HYDRAOS_X', 'BROKKR_X', { HYDRAOS_X: 'new' })).toBe('new');
    expect(warn).not.toHaveBeenCalled();
  });

  it('falls back to the old name and notices it', () => {
    expect(envFallback('HYDRAOS_X', 'BROKKR_X', { BROKKR_X: 'old' })).toBe('old');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('BROKKR_X is an old name that still works; set HYDRAOS_X instead.');
  });

  it('prefers the new name when both are set, without a notice', () => {
    expect(envFallback('HYDRAOS_X', 'BROKKR_X', { HYDRAOS_X: 'new', BROKKR_X: 'old' })).toBe('new');
    expect(warn).not.toHaveBeenCalled();
  });

  it('treats an empty value as unset', () => {
    expect(envFallback('HYDRAOS_X', 'BROKKR_X', { HYDRAOS_X: '', BROKKR_X: 'old' })).toBe('old');
    expect(envFallback('HYDRAOS_X', 'BROKKR_X', { HYDRAOS_X: '', BROKKR_X: '' })).toBeUndefined();
    expect(envFallback('HYDRAOS_X', 'BROKKR_X', {})).toBeUndefined();
  });

  it('notices each old name once per process', () => {
    envFallback('HYDRAOS_X', 'BROKKR_X', { BROKKR_X: 'old' });
    envFallback('HYDRAOS_X', 'BROKKR_X', { BROKKR_X: 'old' });
    envFallback('HYDRAOS_Y', 'BROKKR_Y', { BROKKR_Y: 'old' });
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
