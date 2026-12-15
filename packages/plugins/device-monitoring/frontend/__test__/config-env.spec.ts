import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DeviceMonitoringConfigSchema } from '../../schemas';

const ENV_NAMES = ['AIVEN_THANOS_BASE_URL', 'AIVEN_THANOS_USERNAME', 'AIVEN_THANOS_PASSWORD'];

describe('DeviceMonitoringConfigSchema environment defaults', () => {
  beforeEach(() => {
    for (const name of ENV_NAMES) vi.stubEnv(name, undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('reads its settings from the environment when the file gives none', () => {
    vi.stubEnv('AIVEN_THANOS_BASE_URL', 'https://thanos.example.com');
    vi.stubEnv('AIVEN_THANOS_USERNAME', 'reader');
    vi.stubEnv('AIVEN_THANOS_PASSWORD', 'secret');

    expect(DeviceMonitoringConfigSchema.parse({})).toEqual({
      thanosBaseUrl: 'https://thanos.example.com',
      thanosUsername: 'reader',
      thanosPassword: 'secret',
    });
  });

  it("applies today's fallbacks when no variable is set", () => {
    expect(DeviceMonitoringConfigSchema.safeParse({}).data).toEqual({
      thanosBaseUrl: '',
      thanosUsername: '',
      thanosPassword: '',
    });
  });
});
