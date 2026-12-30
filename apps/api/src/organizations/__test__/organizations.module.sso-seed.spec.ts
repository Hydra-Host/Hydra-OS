// Proves that the seeded SSO role mappings provider of OrganizationsModule reads the environment and
// that Nest injects its value into OrganizationSsoService. Setup: the real provider, mocked collaborators.
import type { Provider } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { RbacService } from '@repo/auth/rbac';
import 'reflect-metadata';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuthType } from '../../auth/identity-context';
import { ContextService } from '../../common/context/context.service';
import { EventLogService } from '../../event-log/event-log.service';
import { OPERATOR_SSO_SEEDED_ROLE_MAPPINGS } from '../sso/operator-sso-seed';
import { OrganizationSsoRepository } from '../sso/organization-sso.repository';
import { OrganizationSsoService } from '../sso/organization-sso.service';
import { SsoClaimRules } from '../sso/sso-claim-rules';
import { SsoDiscoveryBudget } from '../sso/sso-discovery-budget';
import { SsoProviderWriteThrottle } from '../sso/sso-provider-write-throttle';
import { SsoRoleMappingsRepository } from '../sso/sso-role-mapping.repository';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const ISSUER = 'https://idp.example.com';
const LOCK_TX = { transaction: 'role-lock' };

function isSeededRoleMappingsProvider(provider: Provider): boolean {
  return (
    typeof provider === 'object' &&
    provider !== null &&
    'provide' in provider &&
    provider.provide === OPERATOR_SSO_SEEDED_ROLE_MAPPINGS
  );
}

async function seededRoleMappingsProvider(): Promise<Provider> {
  const { OrganizationsModule } = await import('../organizations.module');
  const providers: Provider[] = Reflect.getMetadata('providers', OrganizationsModule) ?? [];
  const provider = providers.find(isSeededRoleMappingsProvider);
  if (!provider) throw new Error('OrganizationsModule has no seeded role mappings provider');
  return provider;
}

async function compile(provider: Provider) {
  const upsert = vi.fn().mockResolvedValue(undefined);
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const moduleRef = await Test.createTestingModule({ providers: [OrganizationSsoService, provider] })
    .useMocker((token) => {
      if (token === OrganizationSsoRepository) {
        return {
          findByProviderId: vi.fn().mockResolvedValue(null),
          create: vi.fn((data: Record<string, unknown>) => Promise.resolve({ ...data, domainVerifiedAt: null })),
        };
      }
      if (token === ContextService) {
        return {
          organizationId: ORG_ID,
          userId: 'api-key-user',
          requestId: 'request-1',
          actorFields: () => ({ actorType: 'API', actorId: 'api-key-user', actorLabel: 'a@example.com' }),
          requestFields: () => ({}),
          identity: { authType: AuthType.ApiKey, user: { id: 'api-key-user' } },
          requirePermission: vi.fn(),
          buildAuditPayload: () => ({ triggeredBy: 'u1', triggeredByEmail: 'a@example.com' }),
        };
      }
      if (token === SsoDiscoveryBudget) return { consume: vi.fn(), recordFailure: vi.fn() };
      if (token === SsoProviderWriteThrottle) return { consume: vi.fn() };
      if (token === EventLogService) return { recordBestEffort: vi.fn() };
      if (token === SsoClaimRules) return { refusalFor: vi.fn().mockResolvedValue(null), verifiedHolderElsewhere: vi.fn().mockResolvedValue(null) };
      if (token === SsoRoleMappingsRepository) return { findAllForProvider: vi.fn().mockResolvedValue([]), upsert };
      if (token === RbacService) {
        const role = { id: 'role-admin', slug: 'admin', organizationId: null, isOwnerCapable: false };
        return {
          listOrganizationRoles: vi.fn().mockResolvedValue([role]),
          getRoleById: vi.fn().mockResolvedValue(role),
          withOwnerLock: vi.fn((_organizationId: string, action: (tx: unknown) => unknown) => action(LOCK_TX)),
        };
      }
      if (token === 'SSO_OIDC_DISCOVERY') {
        return () =>
          Promise.resolve({
            issuer: ISSUER,
            discoveryEndpoint: `${ISSUER}/.well-known/openid-configuration`,
            authorizationEndpoint: `${ISSUER}/authorize`,
            tokenEndpoint: `${ISSUER}/token`,
            jwksEndpoint: `${ISSUER}/jwks`,
            userInfoEndpoint: `${ISSUER}/userinfo`,
            tokenEndpointAuthentication: 'client_secret_basic',
          });
      }
      return logger;
    })
    .compile();
  return { moduleRef, upsert };
}

describe('OrganizationsModule seeded SSO role mappings', () => {
  const savedEnv = { ...process.env };

  beforeAll(() => {
    process.env.NODE_ENV = 'test';
    for (const key of ['BASE_URL', 'S3_ENDPOINT_URL']) process.env[key] ??= 'http://localhost';
    process.env.DATABASE_URL ??= 'postgresql://stub:stub@localhost:5432/stub';
    process.env.REDIS_URL = 'redis://localhost:6379';
    for (const key of ['HH_ENV', 'S3_ACCESS_KEY_ID', 'S3_BUCKET', 'S3_SECRET_ACCESS_KEY', 'DEVICE_TOKEN_PEPPER']) {
      process.env[key] ??= 'stub';
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(() => {
    process.env = savedEnv;
  });

  const stubMappingsEnv = (mappings: string) => {
    vi.stubEnv('BETTER_AUTH_SECRET', 'test-better-auth-secret-at-least-32-chars-long');
    vi.stubEnv('HYDRAOS_BOOTSTRAP_SSO_ISSUER', '');
    vi.stubEnv('HYDRAOS_OPERATOR_ORG_ID', ORG_ID);
    vi.stubEnv('HYDRAOS_BOOTSTRAP_SSO_ROLE_MAPPINGS', mappings);
  };
  const create = { issuer: ISSUER, domain: 'example.com', clientId: 'client-1', clientSecret: 'secret-1' };

  it('gives the service the mappings of an environment with no issuer', { timeout: 60_000 }, async () => {
    stubMappingsEnv('{"hydraos.admin":"admin"}');
    const { moduleRef, upsert } = await compile(await seededRoleMappingsProvider());

    expect(moduleRef.get(OPERATOR_SSO_SEEDED_ROLE_MAPPINGS)).toEqual({
      mode: 'mappings',
      organizationId: ORG_ID,
      roleMappings: { 'hydraos.admin': 'admin' },
    });
    await moduleRef.get(OrganizationSsoService).upsertProvider({}, create);

    expect(upsert).toHaveBeenCalledWith(`org-${ORG_ID}`, 'hydraos.admin', 'role-admin', LOCK_TX);
  });

  it('gives the service null when the environment has no role mappings', { timeout: 60_000 }, async () => {
    stubMappingsEnv('');
    const { moduleRef, upsert } = await compile(await seededRoleMappingsProvider());

    expect(moduleRef.get(OPERATOR_SSO_SEEDED_ROLE_MAPPINGS)).toBeNull();
    await moduleRef.get(OrganizationSsoService).upsertProvider({}, create);

    expect(upsert).not.toHaveBeenCalled();
  });
});
