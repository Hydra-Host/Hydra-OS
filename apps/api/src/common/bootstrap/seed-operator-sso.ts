import { INestApplicationContext, Logger } from '@nestjs/common';
import { RbacService } from '@repo/auth/rbac';
import { type SsoOidcDiscovery } from '@repo/sso';
import { getSsoSecretPepper } from '../../auth/sso-secret-pepper';
import { parseOperatorSsoEnv, seedOperatorSso } from '../../organizations/sso/operator-sso-seed';
import { OrganizationSsoProviderWriter } from '../../organizations/sso/organization-sso-provider.writer';
import { OrganizationSsoRepository } from '../../organizations/sso/organization-sso.repository';
import { SsoRoleMappingsRepository } from '../../organizations/sso/sso-role-mapping.repository';
import { PrismaClient } from '../../prisma/prisma.client';
import { getErrorMessage } from '../error-utils';
import { resolveAuthBypassPolicy } from '../local-simulation';

export const OPERATOR_SSO_SEED_LIMIT_MS = 15_000;

function issuerHost(issuer: string): string {
  try {
    return new URL(issuer).host;
  } catch {
    return 'unknown';
  }
}

/** Configures the operator organization's SSO provider from HYDRAOS_BOOTSTRAP_SSO_*; a no-op with no issuer and no role mappings. Never rejects and returns within OPERATOR_SSO_SEED_LIMIT_MS, so a bad value or a silent IdP cannot hold the boot. */
export async function seedOperatorSsoProvider(
  app: INestApplicationContext,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const nest = new Logger('OperatorSsoSeed');
  const logger = {
    log: (message: string) => nest.log(message),
    warn: (message: string) => nest.warn(message),
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const config = parseOperatorSsoEnv(env);
    if (!config) return;

    const prisma = app.get(PrismaClient);
    const repository = app.get(OrganizationSsoRepository);
    const discover = app.get<SsoOidcDiscovery>('SSO_OIDC_DISCOVERY');
    const seed = seedOperatorSso(
      {
        writer: new OrganizationSsoProviderWriter(repository, discover, logger, getSsoSecretPepper(env), {
          allowHttpIssuer: resolveAuthBypassPolicy(env).seedBypassUser,
        }),
        repository,
        roleMappings: app.get(SsoRoleMappingsRepository),
        rbac: app.get(RbacService),
        organizationExists: async (id) => (await prisma.organization.findUnique({ where: { id } })) !== null,
        logger,
      },
      env,
    );
    const limit = new Promise<'limit'>((resolve) => {
      timer = setTimeout(() => resolve('limit'), OPERATOR_SSO_SEED_LIMIT_MS);
    });

    if ((await Promise.race([seed, limit])) === 'limit') {
      // Nothing cancels the seed, so it can still end later; this handler keeps a late failure out of unhandledRejection.
      seed.catch((error: unknown) => {
        nest.warn(`Operator SSO seed failed after its time limit: ${getErrorMessage(error)}`);
      });
      const scope = config.mode === 'provider' ? `issuer host ${issuerHost(config.issuer)}` : 'role mappings only';
      nest.error(
        `Operator SSO seed did not finish in ${OPERATOR_SSO_SEED_LIMIT_MS / 1000} s (${scope}); the hub continues to boot`,
      );
    }
  } catch (error) {
    nest.error(`Operator SSO seed failed; the hub continues to boot: ${getErrorMessage(error)}`);
  } finally {
    clearTimeout(timer);
  }
}
