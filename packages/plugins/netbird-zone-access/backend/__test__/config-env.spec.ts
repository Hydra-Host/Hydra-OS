import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NetbirdZoneAccessConfigSchema } from '../../schemas';

const ENV_NAMES = [
  'NETBIRD_API_TOKEN',
  'NETBIRD_API_URL',
  'NETBIRD_GROUP_BRIDGES',
  'NETBIRD_GROUP_SUPPORT',
  'NETBIRD_MODE',
  'NETBIRD_ROUTER_MASQUERADE',
  'HYDRAOS_OPERATOR_ORG_ID',
];

describe('NetbirdZoneAccessConfigSchema environment defaults', () => {
  beforeEach(() => {
    for (const name of ENV_NAMES) vi.stubEnv(name, undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('reads its settings from the environment when the file gives none', () => {
    vi.stubEnv('NETBIRD_API_TOKEN', 'nbp_token');
    vi.stubEnv('NETBIRD_API_URL', 'https://netbird.example.com');
    vi.stubEnv('NETBIRD_GROUP_BRIDGES', 'Bridges');
    vi.stubEnv('NETBIRD_GROUP_SUPPORT', 'Support');
    vi.stubEnv('NETBIRD_MODE', 'plan');
    vi.stubEnv('NETBIRD_ROUTER_MASQUERADE', 'false');
    vi.stubEnv('HYDRAOS_OPERATOR_ORG_ID', '77777777-7777-4777-8777-777777777777');

    expect(NetbirdZoneAccessConfigSchema.parse({})).toEqual({
      apiBaseUrl: 'https://netbird.example.com',
      apiToken: 'nbp_token',
      sharedGroupBridges: 'Bridges',
      sharedGroupSupport: 'Support',
      mode: 'plan',
      routerMasquerade: false,
      adminOrganizationId: '77777777-7777-4777-8777-777777777777',
    });
  });

  it('needs only the token when no variable is set', () => {
    const failingPaths = NetbirdZoneAccessConfigSchema.safeParse({}).error?.issues.map((issue) => issue.path.join('.'));

    expect(failingPaths).toEqual(['apiToken']);
  });

  it('points a token with no URL at NetBird cloud', () => {
    vi.stubEnv('NETBIRD_API_TOKEN', 'nbp_token');

    expect(NetbirdZoneAccessConfigSchema.parse({}).apiBaseUrl).toBe('https://api.netbird.io');
  });

  it('refuses a URL that does not parse', () => {
    vi.stubEnv('NETBIRD_API_TOKEN', 'nbp_token');
    vi.stubEnv('NETBIRD_API_URL', 'netbird.example.com');

    const issues = NetbirdZoneAccessConfigSchema.safeParse({}).error?.issues ?? [];

    expect(issues.map((issue) => [issue.path.join('.'), issue.message])).toEqual([
      ['apiBaseUrl', 'NETBIRD_API_URL must be the URL of the NetBird management API'],
    ]);
  });

  it('falls back to the shared group defaults, apply and no admin organization when only the token and the URL are set', () => {
    vi.stubEnv('NETBIRD_API_TOKEN', 'nbp_token');
    vi.stubEnv('NETBIRD_API_URL', 'https://netbird.example.com');

    expect(NetbirdZoneAccessConfigSchema.parse({})).toEqual({
      apiBaseUrl: 'https://netbird.example.com',
      apiToken: 'nbp_token',
      sharedGroupBridges: 'Brokkr Bridges',
      sharedGroupSupport: 'Support Agents',
      mode: 'apply',
      routerMasquerade: true,
      adminOrganizationId: '',
    });
  });

  it.each(['Plan', 'dry-run', 'plan '])('refuses the mode %j instead of falling back to apply', (mode) => {
    vi.stubEnv('NETBIRD_API_TOKEN', 'nbp_token');
    vi.stubEnv('NETBIRD_API_URL', 'https://netbird.example.com');
    vi.stubEnv('NETBIRD_MODE', mode);

    const failingPaths = NetbirdZoneAccessConfigSchema.safeParse({}).error?.issues.map((issue) => issue.path.join('.'));

    expect(failingPaths).toEqual(['mode']);
  });

  it.each([
    ['false', false],
    ['FALSE', false],
    [' False ', false],
    ['true', true],
    ['TRUE', true],
    [' true ', true],
    ['', true],
    ['   ', true],
  ])('reads NETBIRD_ROUTER_MASQUERADE %j as %s', (value, expected) => {
    vi.stubEnv('NETBIRD_API_TOKEN', 'nbp_token');
    vi.stubEnv('NETBIRD_ROUTER_MASQUERADE', value);

    expect(NetbirdZoneAccessConfigSchema.parse({}).routerMasquerade).toBe(expected);
  });

  it.each(['flase', '0', 'no', 'off'])('fails the settings parse for NETBIRD_ROUTER_MASQUERADE %j', (value) => {
    vi.stubEnv('NETBIRD_API_TOKEN', 'nbp_token');
    vi.stubEnv('NETBIRD_ROUTER_MASQUERADE', value);

    expect(() => NetbirdZoneAccessConfigSchema.safeParse({})).toThrow('NETBIRD_ROUTER_MASQUERADE must be true or false');
  });

  it('takes a routerMasquerade given in the settings over the environment', () => {
    vi.stubEnv('NETBIRD_API_TOKEN', 'nbp_token');
    vi.stubEnv('NETBIRD_ROUTER_MASQUERADE', 'true');

    expect(NetbirdZoneAccessConfigSchema.parse({ routerMasquerade: false }).routerMasquerade).toBe(false);
  });
});
