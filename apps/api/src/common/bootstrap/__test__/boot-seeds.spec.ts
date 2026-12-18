// Proves the hub boot seed list keeps its order, passes each seed the arguments of the boot, and stops at the first throw.
// Setup: each seeder module is a mock that records its name; the container is an empty testing module.
import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { BOOT_SEEDS, runBootSeeds } from '../boot-seeds';

const mocks = vi.hoisted(() => {
  const calls: string[] = [];
  const seed = (name: string) =>
    vi.fn((..._args: unknown[]) => {
      calls.push(name);
      return Promise.resolve();
    });
  return {
    calls,
    seedRbac: seed('rbac'),
    bootstrapInstanceOperator: seed('instance-operator'),
    seedSandbox: seed('sandbox'),
    seedSandboxZone: seed('sandbox-zone'),
    seedBypassUser: seed('bypass-user'),
    seedOperatorAutomationKey: seed('operator-automation-key'),
    seedEgressReaderKey: seed('egress-reader-key'),
    seedOperatorSsoProvider: seed('operator-sso'),
    seedSsoProviders: seed('local-sso'),
  };
});

vi.mock('../seed-rbac', () => ({ seedRbac: mocks.seedRbac }));
vi.mock('../operator-bootstrap', () => ({ bootstrapInstanceOperator: mocks.bootstrapInstanceOperator }));
vi.mock('../seed-sandbox', () => ({ seedSandbox: mocks.seedSandbox }));
vi.mock('../seed-sandbox-zone', () => ({ seedSandboxZone: mocks.seedSandboxZone }));
vi.mock('../seed-bypass-user', () => ({ seedBypassUser: mocks.seedBypassUser }));
vi.mock('../seed-operator-automation-key', () => ({
  seedOperatorAutomationKey: mocks.seedOperatorAutomationKey,
  seedEgressReaderKey: mocks.seedEgressReaderKey,
}));
vi.mock('../seed-operator-sso', () => ({ seedOperatorSsoProvider: mocks.seedOperatorSsoProvider }));
vi.mock('../seed-sso-provider', () => ({ seedSsoProviders: mocks.seedSsoProviders }));

const ORDER = [
  'rbac',
  'instance-operator',
  'sandbox',
  'sandbox-zone',
  'bypass-user',
  'operator-automation-key',
  'egress-reader-key',
  'operator-sso',
  'local-sso',
];

describe('boot seeds', () => {
  let app: INestApplicationContext;

  beforeAll(async () => {
    app = await Test.createTestingModule({}).compile();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.calls.length = 0;
  });

  it('holds the eight seeds in the boot order', () => {
    expect(BOOT_SEEDS.map((seed) => seed.name)).toEqual(ORDER);
  });

  it('runs each seed once, in order, with the arguments of the boot', async () => {
    await runBootSeeds(app);

    expect(mocks.calls).toEqual(ORDER);
    expect(mocks.seedBypassUser).toHaveBeenCalledTimes(1);
    expect(mocks.seedBypassUser).toHaveBeenCalledWith(app, {
      authClientToken: 'AUTH_CLIENT',
      rehashCredential: true,
    });
    for (const seed of [
      mocks.seedRbac,
      mocks.bootstrapInstanceOperator,
      mocks.seedSandbox,
      mocks.seedOperatorAutomationKey,
      mocks.seedEgressReaderKey,
      mocks.seedOperatorSsoProvider,
      mocks.seedSsoProviders,
    ]) {
      expect(seed).toHaveBeenCalledTimes(1);
      expect(seed).toHaveBeenCalledWith(app);
    }
  });

  it('stops at the first seed that throws', async () => {
    mocks.seedSandbox.mockRejectedValueOnce(new Error('[bootstrap] sandbox seed requires SEED_PASSWORD'));

    await expect(runBootSeeds(app)).rejects.toThrow('SEED_PASSWORD');

    expect(mocks.calls).toEqual(['rbac', 'instance-operator']);
  });

  it.each(['operator-automation-key', 'operator-sso'])(
    'runs %s after each seed that can create the operator organization',
    (operatorSeed) => {
      const names = BOOT_SEEDS.map((seed) => seed.name);
      const operatorIndex = names.indexOf(operatorSeed);

      expect(operatorIndex).toBeGreaterThanOrEqual(0);
      for (const organizationSeed of ['instance-operator', 'sandbox', 'bypass-user']) {
        const seedIndex = names.indexOf(organizationSeed);
        expect(seedIndex, organizationSeed).toBeGreaterThanOrEqual(0);
        expect(operatorIndex, organizationSeed).toBeGreaterThan(seedIndex);
      }
    },
  );
});
