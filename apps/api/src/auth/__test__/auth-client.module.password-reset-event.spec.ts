// Proves the host builders write one best-effort user row per password reset event and skip a user with no organization.
import { Logger } from '@nestjs/common';
import { createAuthClient } from '@repo/auth';
import { RequestSource } from '@repo/database';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildDatabase,
  credentialRow,
  memberRow,
  ORIGIN,
  type Tables,
  userRow,
} from '../../../../../packages/auth/src/__test__/sso-fake-database';
import { DesignationOperatorPolicy } from '../../common/authz/operator-policy';
import { ContextService } from '../../common/context/context.service';
import { buildOnPasswordResetCompleted, buildOnPasswordResetRequested } from '../auth-client.module';

function build() {
  const eventLog = { recordBestEffort: vi.fn().mockResolvedValue(undefined) };
  const contextService = {
    requestFields: vi.fn().mockReturnValue({
      method: 'POST',
      path: '/api/v1/auth/request-password-reset',
      ipAddress: '203.0.113.9',
      userAgent: 'vitest',
    }),
    requestId: 'req-1',
  };
  return {
    eventLog,
    onRequested: buildOnPasswordResetRequested(eventLog as never, contextService as never),
    onCompleted: buildOnPasswordResetCompleted(eventLog as never, contextService as never),
  };
}

const event = (organizationId: string | null) => ({ userId: 'user-1', email: 'person@example.com', organizationId });

const sharedRow = {
  organizationId: 'org-1',
  tier: 'EVIDENCE',
  durability: 'BEST_EFFORT',
  actorType: RequestSource.UI,
  apiKeyId: null,
  apiKeyLabel: null,
  method: 'POST',
  path: '/api/v1/auth/request-password-reset',
  ipAddress: '203.0.113.9',
  userAgent: 'vitest',
  requestId: 'req-1',
  resource: 'user',
  targetId: 'user-1',
  targetLabel: 'person@example.com',
  outcome: 'SUCCEEDED',
};

afterEach(() => vi.restoreAllMocks());

describe('buildOnPasswordResetRequested', () => {
  it('writes a user.password-reset-requested row with no actor and the user as target', async () => {
    const { eventLog, onRequested } = build();

    await onRequested(event('org-1'));

    expect(eventLog.recordBestEffort).toHaveBeenCalledTimes(1);
    expect(eventLog.recordBestEffort).toHaveBeenCalledWith({
      ...sharedRow,
      action: 'password-reset-requested',
      actionKey: 'user.password-reset-requested',
      actorId: null,
      actorLabel: null,
    });
  });

  it('writes no row and logs a line when the user has no organization', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const { eventLog, onRequested } = build();

    await onRequested(event(null));

    expect(eventLog.recordBestEffort).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('user=user-1'));
  });
});

describe('buildOnPasswordResetCompleted', () => {
  it('writes a user.password-reset-completed row with the user as actor and target', async () => {
    const { eventLog, onCompleted } = build();

    await onCompleted(event('org-1'));

    expect(eventLog.recordBestEffort).toHaveBeenCalledTimes(1);
    expect(eventLog.recordBestEffort).toHaveBeenCalledWith({
      ...sharedRow,
      action: 'password-reset-completed',
      actionKey: 'user.password-reset-completed',
      actorId: 'user-1',
      actorLabel: 'person@example.com',
    });
  });

  it('writes no row when the user has no organization', async () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const { eventLog, onCompleted } = build();

    await onCompleted(event(null));

    expect(eventLog.recordBestEffort).not.toHaveBeenCalled();
  });
});

describe('password reset rows of a real request', () => {
  it('carry the provenance of the request that raised them after the handler has answered', async () => {
    const contextService = new ContextService(new DesignationOperatorPolicy());
    const eventLog = { recordBestEffort: vi.fn().mockResolvedValue(undefined) };
    const tables: Tables = {
      user: [userRow('member-user', 'member@acme.test')],
      account: [credentialRow('member-user', 'original-password-hash')],
      session: [],
      verification: [],
      invitation: [],
      member: [memberRow('member-user', 'org-1', [{ resource: 'device', action: 'read' }])],
      ssoProvider: [],
    };
    const tokens: string[] = [];
    const auth = createAuthClient({
      prismaClient: buildDatabase(tables),
      relaxRateLimit: true,
      relaxBreachCheck: true,
      sendResetPassword: async ({ token }) => {
        tokens.push(token);
      },
      onPasswordResetRequested: buildOnPasswordResetRequested(eventLog as never, contextService),
      onPasswordResetCompleted: buildOnPasswordResetCompleted(eventLog as never, contextService),
    });
    const post = (path: string, body: object, requestId: string) => {
      let answer: Promise<Response> | undefined;
      contextService.run(
        {
          requestId,
          method: 'POST',
          path: `/api/v1/auth/${path}`,
          ipAddress: '203.0.113.9',
          userAgent: 'vitest',
        },
        () => {
          answer = auth.handler(
            new Request(`${ORIGIN}/api/v1/auth/${path}`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', origin: ORIGIN },
              body: JSON.stringify(body),
            }),
          );
        },
      );
      if (!answer) throw new Error('handler did not run');
      return answer;
    };

    await post('request-password-reset', { email: 'member@acme.test' }, 'req-request');
    await post('reset-password', { newPassword: 'a-brand-new-password-42', token: tokens[0] }, 'req-reset');
    await vi.waitFor(() => expect(eventLog.recordBestEffort).toHaveBeenCalledTimes(2));
    expect(eventLog.recordBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({
        actionKey: 'user.password-reset-requested',
        organizationId: 'org-1',
        actorId: null,
        targetId: 'member-user',
        requestId: 'req-request',
        method: 'POST',
        path: '/api/v1/auth/request-password-reset',
        ipAddress: '203.0.113.9',
        userAgent: 'vitest',
      }),
    );
    expect(eventLog.recordBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({
        actionKey: 'user.password-reset-completed',
        organizationId: 'org-1',
        actorId: 'member-user',
        requestId: 'req-reset',
        path: '/api/v1/auth/reset-password',
        ipAddress: '203.0.113.9',
      }),
    );
  });
});
