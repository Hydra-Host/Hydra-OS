// Proves SecretRevealConfig parses the reveal limit variables at boot: defaults, 0 turns the limit off, a malformed value fails boot.
import type { ConfigService } from '@nestjs/config';
import { describe, expect, it } from 'vitest';
import { SecretRevealConfig } from '../secret-reveal.config';

const DEVICES = 'HYDRAOS_SECRET_REVEAL_LIMIT_DEVICES';
const WINDOW = 'HYDRAOS_SECRET_REVEAL_LIMIT_WINDOW_MINUTES';

function boot(env: Record<string, string>): SecretRevealConfig {
  const config = new SecretRevealConfig({ get: (key: string) => env[key] } as ConfigService);
  config.onModuleInit();
  return config;
}

describe('SecretRevealConfig', () => {
  it('takes the defaults when both variables are unset', () => {
    const config = boot({});

    expect(config.limitDevices).toBe(10);
    expect(config.windowMinutes).toBe(10);
  });

  it('reads both variables when they are set', () => {
    const config = boot({ [DEVICES]: '25', [WINDOW]: '60' });

    expect(config.limitDevices).toBe(25);
    expect(config.windowMinutes).toBe(60);
  });

  it('turns the limit off with 0 devices', () => {
    expect(boot({ [DEVICES]: '0' }).limitDevices).toBe(0);
  });

  it('takes the default for a whitespace-only value', () => {
    const config = boot({ [DEVICES]: '   ', [WINDOW]: ' ' });

    expect(config.limitDevices).toBe(10);
    expect(config.windowMinutes).toBe(10);
  });

  it.each(['10001', '-1', '1.5', 'abc'])('fails boot for %s devices and names the variable', (value) => {
    expect(() => boot({ [DEVICES]: value })).toThrow(DEVICES);
  });

  it.each(['0', '1441'])('fails boot for %s window minutes and names the variable', (value) => {
    expect(() => boot({ [WINDOW]: value })).toThrow(WINDOW);
  });
});
