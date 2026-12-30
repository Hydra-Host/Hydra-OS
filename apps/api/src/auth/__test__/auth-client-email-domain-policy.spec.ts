// Proves: the hub auth client refuses a listed or reserved address at sign-up and passes the operator provider exemption on.
// Setup: buildAuthClient over a Prisma client with no database behind it, so any query would fail the request.
import { PrismaPg } from '@prisma/adapter-pg';
import {
  createAuthClient,
  EMAIL_NOT_ALLOWED_CODE,
  EMAIL_NOT_ALLOWED_MESSAGE,
  INTERNAL_CLIENT_IP_HEADER,
} from '@repo/auth';
import { buildAuthClient } from 'src/auth/auth-client.module';
import { EmailDomainPolicyService } from 'src/auth/email-domain-policy.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@repo/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@repo/auth')>();
  return { ...actual, createAuthClient: vi.fn(actual.createAuthClient) };
});

const ORIGIN = 'http://localhost:3000';
const REFUSAL = { code: EMAIL_NOT_ALLOWED_CODE, message: EMAIL_NOT_ALLOWED_MESSAGE };

let clientIpCounter = 0;
const nextClientIp = () => `198.51.100.${(clientIpCounter += 1)}`;

async function build() {
  const prismaClient = new PrismaClient({
    adapter: new PrismaPg({ connectionString: 'postgresql://test:test@127.0.0.1:5432/test' }),
  });
  const enqueue = vi.fn(async () => {});
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const contextService = {
    requestFields: vi.fn(() => ({ method: 'POST', path: null, ipAddress: '203.0.113.7', userAgent: 'curl/8.0' })),
    requestId: 'req-1',
    identity: undefined,
  };
  const eventLog = { recordBestEffort: vi.fn(async (_write: unknown) => {}) };
  const policy = new EmailDomainPolicyService(
    contextService as never,
    eventLog as never,
    {
      findOperatorOrganizationId: vi.fn(async (configuredId: string | null) => configuredId),
      findDomainsOfOrganization: vi.fn(async (organizationId: string) =>
        organizationId === 'operator-org' ? ['operator.example'] : [],
      ),
      isProviderOfOrganization: vi.fn(
        async (providerId: string, organizationId: string) =>
          providerId === 'operator-sso' && organizationId === 'operator-org',
      ),
    } as never,
    logger as never,
  );
  await policy.refresh();
  const authClient = buildAuthClient(
    prismaClient,
    { canDeliver: () => true },
    { enqueue },
    null,
    { provision: vi.fn(async () => {}) },
    eventLog as never,
    contextService as never,
    { findStrictByBreakGlassUser: vi.fn(async () => []), findOrganizationIdOfProvider: vi.fn(async () => null) },
    null,
    policy,
  );
  const post = async (path: string, body: unknown) => {
    const response = await authClient.handler(
      new Request(`${ORIGIN}/api/v1/auth${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, [INTERNAL_CLIENT_IP_HEADER]: nextClientIp() },
        body: JSON.stringify(body),
      }),
    );
    const parsed: unknown = await response.json();
    return { status: response.status, body: parsed };
  };
  return { post, enqueue, logger, eventLog };
}

beforeEach(() => {
  vi.stubEnv('BETTER_AUTH_SECRET', 'x'.repeat(40));
  vi.stubEnv('BETTER_AUTH_URL', ORIGIN);
  vi.stubEnv('HYDRAOS_OPERATOR_ORG_ID', 'operator-org');
  vi.stubEnv('AUTH_ALLOW_UNVERIFIED_SIGNUP', '');
  vi.stubEnv('AUTH_BYPASS_ENABLED', '');
  vi.stubEnv('LOCAL_SIMULATION_ENABLED', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('the hub auth client under the email domain policy', () => {
  it.each([
    ['blocked', 'twprobe1797087380@euploading.com', 'blocked-domain'],
    ['blocked subdomain', 'probe@a.b.euploading.com', 'blocked-domain'],
    ['disposable', 'probe@mailinator.com', 'disposable-domain'],
    ['reserved operator', 'staff@operator.example', 'reserved-domain'],
    ['unparsable', 'probe@euploading.com@example.com', 'unparsable-address'],
  ])('refuses a sign-up code for a %s address, queues no email and audits it', async (_name, email, reason) => {
    const { post, enqueue, logger, eventLog } = await build();

    expect(await post('/sign-up/request-code', { email })).toEqual({ status: 400, body: REFUSAL });
    expect(enqueue).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`flow=sign-up reason=${reason} `));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('ip=203.0.113.7 userAgent="curl/8.0"'));
    expect(JSON.stringify([logger.warn.mock.calls, eventLog.recordBestEffort.mock.calls])).not.toContain(
      email.split('@')[0],
    );
    expect(eventLog.recordBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'operator-org', actionKey: 'email-address.refused', errorCode: reason }),
    );
  });

  it.each([['/sign-up/complete'], ['/sign-up/email']])('refuses a reserved address on %s', async (path) => {
    const { post } = await build();

    expect(
      await post(path, {
        email: 'staff@operator.example',
        code: '123456',
        password: 'correct horse battery staple',
        name: 'Ada Lovelace',
        firstName: 'Ada',
        lastName: 'Lovelace',
      }),
    ).toEqual({ status: 400, body: REFUSAL });
  });

  describe('where the operator organization is named by HYDRAOS_OPERATOR_ORG_ID and holds no designation flag', () => {
    it('reserves the SSO domain of that organization and refuses open sign-up on it', async () => {
      const { post, enqueue } = await build();

      expect(await post('/sign-up/request-code', { email: 'staff@operator.example' })).toEqual({
        status: 400,
        body: REFUSAL,
      });
      expect(enqueue).not.toHaveBeenCalled();
    });

    it('hands the operator provider exemption to the auth package', async () => {
      await build();

      const exempt = vi.mocked(createAuthClient).mock.lastCall?.[0].isEmailPolicyExemptSsoProvider;

      await expect(exempt?.('operator-sso')).resolves.toBe(true);
      await expect(exempt?.('customer-sso')).resolves.toBe(false);
    });
  });
});
