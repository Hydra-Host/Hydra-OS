// Drives a real reset request and redemption through createAuthClient against a disposable DB and reads the
// stored event rows back, with a real ContextService, EventLogService and repository. Needs DATABASE_URL.
import { createAuthClient } from '@repo/auth';
import { requireSystemRoleId } from '@repo/auth/rbac';
import { createPrismaClientOptions, OrganizationMembershipRole } from '@repo/database';
import { randomUUID } from 'crypto';
import { DesignationOperatorPolicy } from 'src/common/authz/operator-policy';
import { ContextService } from 'src/common/context/context.service';
import { EventLogRepository } from 'src/event-log/event-log.repository';
import { EventLogService } from 'src/event-log/event-log.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildOnPasswordResetCompleted, buildOnPasswordResetRequested } from '../auth-client.module';

const BASE = 'http://localhost/api/v1/auth';
const PASSWORD = 'original-password-123';

const connectionString = process.env.DATABASE_URL;

describe.skipIf(!connectionString)('password reset event logging (integration, real better-auth pipeline)', () => {
  let prisma: PrismaClient;
  let systemMemberRoleId: string;
  const userIds: string[] = [];
  const organizationIds: string[] = [];
  const logger = { log: () => {}, error: () => {}, warn: () => {}, debug: () => {}, verbose: () => {} };

  beforeAll(async () => {
    prisma = new PrismaClient(createPrismaClientOptions({ connectionString: connectionString! }));
    systemMemberRoleId = await requireSystemRoleId(prisma, OrganizationMembershipRole.Member);
  });

  afterAll(async () => {
    await prisma.eventLog.deleteMany({ where: { targetId: { in: userIds } } });
    await prisma.organization.deleteMany({ where: { id: { in: organizationIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  function makeAuth() {
    const contextService = new ContextService(new DesignationOperatorPolicy());
    const eventLog = new EventLogService(new EventLogRepository(prisma), logger as never, contextService);
    const tokens: string[] = [];
    const auth = createAuthClient({
      prismaClient: prisma,
      relaxOrigins: true,
      relaxBreachCheck: true,
      relaxEmailVerification: true,
      relaxRateLimit: true,
      sendResetPassword: async ({ token }) => {
        tokens.push(token);
      },
      onPasswordResetRequested: buildOnPasswordResetRequested(eventLog, contextService),
      onPasswordResetCompleted: buildOnPasswordResetCompleted(eventLog, contextService),
    });
    const post = (route: string, body: unknown, requestId: string) => {
      let answer: Promise<Response> | undefined;
      contextService.run(
        { requestId, method: 'POST', path: `/api/v1/auth${route}`, ipAddress: '203.0.113.9', userAgent: 'vitest' },
        () => {
          answer = auth.handler(
            new Request(`${BASE}${route}`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            }),
          );
        },
      );
      if (!answer) throw new Error('handler did not run');
      return answer;
    };
    return { post, tokens };
  }

  async function signUpWithOrg() {
    const harness = makeAuth();
    const email = `reset-events-${randomUUID()}@example.com`;
    const signUp = await harness.post(
      '/sign-up/email',
      { email, password: PASSWORD, name: email, firstName: 'Reset', lastName: 'Events' },
      randomUUID(),
    );
    expect(signUp.status).toBe(200);
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    userIds.push(user.id);
    const org = await prisma.organization.create({
      data: { name: `reset-events-${randomUUID()}`, tenantType: 'SupplyCustomer' },
    });
    organizationIds.push(org.id);
    await prisma.member.create({
      data: {
        userId: user.id,
        organizationId: org.id,
        role: OrganizationMembershipRole.Member,
        assignedRoleId: systemMemberRoleId,
        isDefaultOrg: true,
      },
    });
    return { ...harness, email, userId: user.id, organizationId: org.id };
  }

  async function rowsFor(userId: string, actionKey: string) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const rows = await prisma.eventLog.findMany({ where: { targetId: userId, actionKey } });
      if (rows.length > 0) return rows;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return [];
  }

  it('stores one request row with no actor and one completion row with the user as actor, with the request provenance', async () => {
    const { post, tokens, email, userId, organizationId } = await signUpWithOrg();

    expect((await post('/request-password-reset', { email }, 'req-reset-request')).status).toBe(200);
    expect(
      (await post('/reset-password', { newPassword: 'a-brand-new-password-42', token: tokens[0] }, 'req-reset-redeem'))
        .status,
    ).toBe(200);

    const requested = await rowsFor(userId, 'user.password-reset-requested');
    expect(requested).toHaveLength(1);
    expect(requested[0]).toMatchObject({
      organizationId,
      actorId: null,
      targetId: userId,
      outcome: 'SUCCEEDED',
      requestId: 'req-reset-request',
      method: 'POST',
      path: '/api/v1/auth/request-password-reset',
      ipAddress: '203.0.113.9',
      userAgent: 'vitest',
    });

    const completed = await rowsFor(userId, 'user.password-reset-completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      organizationId,
      actorId: userId,
      targetId: userId,
      outcome: 'SUCCEEDED',
      requestId: 'req-reset-redeem',
      path: '/api/v1/auth/reset-password',
    });
  });
});
