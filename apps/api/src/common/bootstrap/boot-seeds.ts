import type { INestApplicationContext } from '@nestjs/common';
import { bootstrapInstanceOperator } from './operator-bootstrap';
import { seedBypassUser } from './seed-bypass-user';
import { seedEgressReaderKey, seedOperatorAutomationKey } from './seed-operator-automation-key';
import { seedOperatorSsoProvider } from './seed-operator-sso';
import { seedRbac } from './seed-rbac';
import { seedSandbox } from './seed-sandbox';
import { seedSandboxZone } from './seed-sandbox-zone';
import { seedSsoProviders } from './seed-sso-provider';

export interface BootSeed {
  readonly name: string;
  run(app: INestApplicationContext): Promise<void>;
}

// order is load-bearing: a seed runs after each seed whose rows it reads
export const BOOT_SEEDS: readonly BootSeed[] = [
  { name: 'rbac', run: (app) => seedRbac(app) },
  { name: 'instance-operator', run: (app) => bootstrapInstanceOperator(app) },
  { name: 'sandbox', run: (app) => seedSandbox(app) },
  { name: 'sandbox-zone', run: (app) => seedSandboxZone(app) },
  {
    name: 'bypass-user',
    run: (app) => seedBypassUser(app, { authClientToken: 'AUTH_CLIENT', rehashCredential: true }),
  },
  { name: 'operator-automation-key', run: (app) => seedOperatorAutomationKey(app) },
  { name: 'egress-reader-key', run: (app) => seedEgressReaderKey(app) },
  { name: 'operator-sso', run: (app) => seedOperatorSsoProvider(app) },
  { name: 'local-sso', run: (app) => seedSsoProviders(app) },
];

export async function runBootSeeds(app: INestApplicationContext): Promise<void> {
  for (const seed of BOOT_SEEDS) {
    await seed.run(app);
  }
}
