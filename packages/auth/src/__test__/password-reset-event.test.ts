// Proves the password reset request and completion callbacks over the real request-password-reset and
// reset-password handlers, on the fake database of the SSO tests.
import { Logger } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';

import { createAuthClient, type PasswordResetEvent } from '../index';
import { createPasswordResetEvents } from '../password-reset-events';
import {
  buildDatabase,
  credentialRow,
  memberRow,
  ORIGIN,
  type Row,
  type Tables,
  userRow,
} from './sso-fake-database';

const KNOWN_EMAIL = 'member@acme.test';
const UNKNOWN_EMAIL = 'nobody@acme.test';

const settle = () => new Promise((resolve) => setTimeout(resolve, 25));

const harness = (
  callbacks: {
    onPasswordResetRequested?: (event: PasswordResetEvent) => Promise<void>;
    onPasswordResetCompleted?: (event: PasswordResetEvent) => Promise<void>;
  },
  overrides: Partial<Tables> = {},
) => {
  const tables: Tables = {
    user: [userRow('member-user', KNOWN_EMAIL)],
    account: [credentialRow('member-user', 'original-password-hash')],
    session: [],
    verification: [],
    invitation: [],
    member: [memberRow('member-user', 'org-1', [{ resource: 'device', action: 'read' }])],
    ssoProvider: [],
    ...overrides,
  };
  const sentTokens: string[] = [];
  const auth = createAuthClient({
    prismaClient: buildDatabase(tables),
    relaxRateLimit: true,
    relaxBreachCheck: true,
    sendResetPassword: async ({ token }) => {
      sentTokens.push(token);
    },
    ...callbacks,
  });
  const post = (path: string, body: Row) =>
    auth.handler(
      new Request(`${ORIGIN}/api/v1/auth/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify(body),
      }),
    );
  const request = async (email: string) => {
    const response = await post('request-password-reset', { email });
    return { status: response.status, body: await response.json() };
  };
  return { post, request, sentTokens };
};

describe('password reset events', () => {
  it('calls the request callback once with the next-session organization for a known address', async () => {
    const onPasswordResetRequested = vi.fn(async () => {});
    const { request } = harness({ onPasswordResetRequested });

    await request(KNOWN_EMAIL);
    await settle();

    expect(onPasswordResetRequested).toHaveBeenCalledTimes(1);
    expect(onPasswordResetRequested).toHaveBeenCalledWith({
      userId: 'member-user',
      email: KNOWN_EMAIL,
      organizationId: 'org-1',
    });
  });

  it('does not call the request callback for an unknown address and answers both addresses alike', async () => {
    const onPasswordResetRequested = vi.fn(async () => {});
    const { request } = harness({ onPasswordResetRequested });

    const known = await request(KNOWN_EMAIL);
    const unknown = await request(UNKNOWN_EMAIL);
    await settle();

    expect(onPasswordResetRequested).toHaveBeenCalledTimes(1);
    expect(unknown).toEqual(known);
  });

  it('answers a known address the same when the request callback throws', async () => {
    const baseline = await harness({}).request(KNOWN_EMAIL);
    const onPasswordResetRequested = vi.fn(async () => {
      throw new Error('event log unavailable');
    });
    const { request, sentTokens } = harness({ onPasswordResetRequested });

    const answered = await request(KNOWN_EMAIL);
    await settle();

    expect(onPasswordResetRequested).toHaveBeenCalledTimes(1);
    expect(answered).toEqual(baseline);
    expect(sentTokens).toHaveLength(1);
  });

  it('does not wait for the request callback before answering', async () => {
    let release: () => void = () => {};
    const onPasswordResetRequested = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const { request } = harness({ onPasswordResetRequested });

    const answered = await request(KNOWN_EMAIL);
    await settle();
    release();

    expect(answered.status).toBe(200);
    expect(onPasswordResetRequested).toHaveBeenCalledTimes(1);
  });

  it('calls the completion callback once a reset token is redeemed', async () => {
    const onPasswordResetCompleted = vi.fn(async () => {});
    const { request, post, sentTokens } = harness({ onPasswordResetCompleted });

    await request(KNOWN_EMAIL);
    const redeemed = await post('reset-password', { newPassword: 'a-brand-new-password-42', token: sentTokens[0] });

    await settle();

    expect(redeemed.status).toBe(200);
    expect(onPasswordResetCompleted).toHaveBeenCalledTimes(1);
    expect(onPasswordResetCompleted).toHaveBeenCalledWith({
      userId: 'member-user',
      email: KNOWN_EMAIL,
      organizationId: 'org-1',
    });
  });

  it('completes the reset when the completion callback throws, and a bad token calls nothing', async () => {
    const onPasswordResetCompleted = vi.fn(async () => {
      throw new Error('event log unavailable');
    });
    const { request, post, sentTokens } = harness({ onPasswordResetCompleted });

    const refused = await post('reset-password', { newPassword: 'a-brand-new-password-42', token: 'not-a-token' });
    await request(KNOWN_EMAIL);
    const redeemed = await post('reset-password', { newPassword: 'a-brand-new-password-42', token: sentTokens[0] });

    await settle();

    expect(refused.status).toBe(400);
    expect(redeemed.status).toBe(200);
    expect(onPasswordResetCompleted).toHaveBeenCalledTimes(1);
  });

  it('answers a redeemed reset without waiting for the completion callback', async () => {
    let release: () => void = () => {};
    const onPasswordResetCompleted = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const { request, post, sentTokens } = harness({ onPasswordResetCompleted });

    await request(KNOWN_EMAIL);
    const redeemed = await post('reset-password', { newPassword: 'a-brand-new-password-42', token: sentTokens[0] });
    release();

    expect(redeemed.status).toBe(200);
    expect(onPasswordResetCompleted).toHaveBeenCalledTimes(1);
  });

  it('records the request row and the completion row in the organization of the last session', async () => {
    const grants = [{ resource: 'device', action: 'read' }];
    const onPasswordResetRequested = vi.fn(async () => {});
    const onPasswordResetCompleted = vi.fn(async () => {});
    const { request, post, sentTokens } = harness(
      { onPasswordResetRequested, onPasswordResetCompleted },
      {
        member: [
          { ...memberRow('member-user', 'org-1', grants), isDefaultOrg: true },
          { ...memberRow('member-user', 'org-2', grants), id: 'member-user-2', isDefaultOrg: false },
        ],
        session: [
          {
            id: 'session-1',
            token: 'session-token-1',
            userId: 'member-user',
            activeOrganizationId: 'org-2',
            expiresAt: new Date(Date.now() + 3_600_000),
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
      },
    );

    await request(KNOWN_EMAIL);
    const redeemed = await post('reset-password', { newPassword: 'a-brand-new-password-42', token: sentTokens[0] });
    await settle();

    expect(redeemed.status).toBe(200);
    expect(onPasswordResetRequested).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org-2' }));
    expect(onPasswordResetCompleted).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org-2' }));
  });

  it('resolves the completion organization before the caller revokes the sessions', async () => {
    let lastActive: string | null = 'org-2';
    const onCompleted = vi.fn(async () => {});
    const events = createPasswordResetEvents({
      source: {
        memberships: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return [
            { organizationId: 'org-1', isDefaultOrg: true },
            { organizationId: 'org-2', isDefaultOrg: false },
          ];
        },
        lastActiveOrganizationId: async () => lastActive,
      },
      onCompleted,
    });

    const user = { id: 'member-user', email: KNOWN_EMAIL };
    const request = {};
    await events.completing(request, user);
    lastActive = null;
    events.completed?.(request, user);
    await settle();

    expect(onCompleted).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org-2' }));
  });

  it('drops the completion event without rejecting when the organization lookup fails', async () => {
    const onCompleted = vi.fn(async () => {});
    const events = createPasswordResetEvents({
      source: {
        memberships: async () => {
          throw new Error('lookup down');
        },
        lastActiveOrganizationId: async () => null,
      },
      onCompleted,
    });

    const user = { id: 'member-user', email: KNOWN_EMAIL };
    const request = {};
    await expect(events.completing(request, user)).resolves.toBeUndefined();
    events.completed?.(request, user);
    await settle();

    expect(onCompleted).not.toHaveBeenCalled();
  });

  it.each([['unseen', {}], ['missing', undefined]])(
    'drops the completion event with a warning when the request is %s',
    async (_name, request) => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const onCompleted = vi.fn(async () => {});
      const events = createPasswordResetEvents({
        source: { memberships: async () => [], lastActiveOrganizationId: async () => null },
        onCompleted,
      });

      events.completed?.(request, { id: 'member-user', email: KNOWN_EMAIL });
      await settle();

      expect(onCompleted).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('completion event dropped user=member-user'));
      warn.mockRestore();
    },
  );

  it('drops the request event without an unhandled rejection when the organization lookup fails', async () => {
    const rejections: unknown[] = [];
    const record = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', record);
    const onRequested = vi.fn(async () => {});
    const events = createPasswordResetEvents({
      source: {
        memberships: async () => {
          throw new Error('lookup down');
        },
        lastActiveOrganizationId: async () => null,
      },
      onRequested,
    });

    events.requested?.({ id: 'member-user', email: KNOWN_EMAIL });
    await settle();
    process.off('unhandledRejection', record);

    expect(onRequested).not.toHaveBeenCalled();
    expect(rejections).toEqual([]);
  });

  it('passes a null organization for a user with no memberships', async () => {
    const onRequested = vi.fn(async () => {});
    const onCompleted = vi.fn(async () => {});
    const events = createPasswordResetEvents({
      source: { memberships: async () => [], lastActiveOrganizationId: async () => null },
      onRequested,
      onCompleted,
    });

    events.requested?.({ id: 'member-user', email: KNOWN_EMAIL });
    const user = { id: 'member-user', email: KNOWN_EMAIL };
    const request = {};
    await events.completing(request, user);
    events.completed?.(request, user);
    await settle();

    expect(onRequested).toHaveBeenCalledWith({ userId: 'member-user', email: KNOWN_EMAIL, organizationId: null });
    expect(onCompleted).toHaveBeenCalledWith({ userId: 'member-user', email: KNOWN_EMAIL, organizationId: null });
  });
});
