import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ZoneEastWestNetworkType } from '@repo/database';

import { NetrisConfigSchema, NetrisNetworkTypeSchema } from '../../schemas';

const ENV_NAMES = ['NETRIS_API_URL', 'NETRIS_USERNAME', 'NETRIS_PASSWORD', 'HYDRAOS_OPERATOR_ORG_ID'];

describe('NetrisConfigSchema environment defaults', () => {
  beforeEach(() => {
    for (const name of ENV_NAMES) vi.stubEnv(name, undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('reads the controller URL and credentials from the environment when the file gives none', () => {
    vi.stubEnv('NETRIS_API_URL', 'https://netris.example.test');
    vi.stubEnv('NETRIS_USERNAME', 'api-user');
    vi.stubEnv('NETRIS_PASSWORD', 'api-password');

    expect(NetrisConfigSchema.parse({})).toMatchObject({
      apiUrl: 'https://netris.example.test',
      username: 'api-user',
      password: 'api-password',
    });
  });

  it("applies today's fallbacks when no variable is set, so an image build parses with no runtime env", () => {
    expect(NetrisConfigSchema.parse({})).toEqual({
      apiUrl: 'http://127.0.0.1:9999',
      username: '',
      password: '',
      allocationCidr: '172.16.0.0/12',
      subnetCidr: '172.16.0.0/21',
      gatewayIp: '172.16.0.1',
      adminOrganizationId: '',
    });
  });
});

describe('NetrisNetworkTypeSchema', () => {
  it('lists every core east/west network type in lower case', () => {
    expect([...NetrisNetworkTypeSchema.options].sort()).toEqual(
      Object.values(ZoneEastWestNetworkType)
        .map((type) => type.toLowerCase())
        .sort(),
    );
  });
});
