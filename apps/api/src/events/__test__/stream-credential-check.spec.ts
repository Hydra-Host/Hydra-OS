// proves StreamCredentialCheck emits when the credential or the scope of an open stream changes, with stubbed repositories and fake timers
import type { Session } from '@repo/auth';
import { ContextService } from 'src/common/context/context.service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApiKeyIdentityContext } from 'src/auth/api-key-identity';
import { buildSessionIdentityContext } from 'src/auth/session-identity';
import type { EventViewer } from '../events.types';
import { STREAM_RECHECK_INTERVAL_MS, StreamCredentialCheck } from '../stream-credential-check';

const ORG_ID = 'org-operator';
const USER_ID = 'user-1';
const KEY = { id: 'key-1', referenceId: USER_ID, name: 'key' };
const WIDE_PERMISSIONS = ['admin.servers:read', 'job:read'];
const ALL_DEVICES_VIEWER: EventViewer = { organizationId: null, canReadJobs: true, canReadDevices: true };

const keyRow = { organizationId: ORG_ID, permissions: null, operatorScopeGranted: true, enabled: true, expiresAt: null };

function setup() {
  const state = { permissions: WIDE_PERMISSIONS };
  const logger = { warn: vi.fn(), error: vi.fn(), log: vi.fn() };
  const prisma = { apiKey: { findUnique: vi.fn().mockResolvedValue(keyRow) } };
  const repo = {
    findOrganizationMember: vi.fn().mockResolvedValue({
      role: 'owner',
      assignedRoleId: 'role-1',
      organization: { id: ORG_ID, isInstanceOperator: true, deletedAt: null, suspendedAt: null },
      user: { id: USER_ID, banned: false, banExpires: null },
    }),
    findSessionWithUser: vi.fn(),
    findStrictSsoGate: vi.fn().mockResolvedValue(null),
  };
  const rbacResolver = { resolveEffectivePermissions: vi.fn(async () => new Set(state.permissions)) };
  const operatorAudience = {
    resolvesOperatorScope: vi.fn().mockReturnValue(false),
    isOperatorAudience: vi.fn().mockReturnValue(false),
    pinnedStaffOrganizationId: vi.fn().mockReturnValue(null),
    staffRoleQualifies: vi.fn().mockResolvedValue(false),
  };
  const contextService = new ContextService({ isInstanceOperator: (org) => org.isInstanceOperator === true });
  const check = new StreamCredentialCheck(
    prisma as never,
    repo as never,
    rbacResolver as never,
    operatorAudience as never,
    contextService,
    logger as never,
  );

  async function watch(viewer: EventViewer = ALL_DEVICES_VIEWER) {
    const identity = await buildApiKeyIdentityContext(
      KEY,
      { prisma, repo, rbacResolver, operatorAudience, logger } as never,
      { onStaffHost: false },
    );
    const revoked = vi.fn();
    let subscription: { unsubscribe(): void } | undefined;
    contextService.run({ requestId: 'req-1', identity }, () => {
      subscription = check.watch(viewer).subscribe(revoked);
    });
    return { revoked, unsubscribe: () => subscription?.unsubscribe() };
  }

  async function watchSession(viewer: EventViewer = ALL_DEVICES_VIEWER, onStaffHost = false) {
    const sessionRow = {
      id: 'sid-1',
      userId: USER_ID,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      createdAt: new Date('2026-01-01'),
      staffHost: false,
      activeOrganizationId: ORG_ID,
      ssoProviderId: null,
      user: { id: USER_ID },
    };
    repo.findSessionWithUser.mockResolvedValue(sessionRow);
    const session: Session = { session: sessionRow, user: sessionRow.user } as never;
    const identity = await buildSessionIdentityContext(
      session,
      { repo, rbacResolver, operatorAudience, logger, logExpectedError: (message) => logger.warn(message) } as never,
      { onStaffHost },
    );
    const revoked = vi.fn();
    contextService.run({ requestId: 'req-1', identity, onStaffHost }, () => {
      check.watch(viewer).subscribe(revoked);
    });
    return { revoked, sessionRow };
  }

  return { state, logger, prisma, repo, watch, watchSession };
}

const interval = () => vi.advanceTimersByTimeAsync(STREAM_RECHECK_INTERVAL_MS);

describe('StreamCredentialCheck', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('stays silent while the credential holds and the scope is unchanged', async () => {
    const { watch, prisma } = setup();
    const { revoked } = await watch();

    await interval();
    await interval();

    expect(prisma.apiKey.findUnique).toHaveBeenCalledTimes(3);
    expect(revoked).not.toHaveBeenCalled();
  });

  it('does not check before the first interval has passed', async () => {
    const { watch, prisma } = setup();
    const { revoked } = await watch();
    prisma.apiKey.findUnique.mockClear();

    await vi.advanceTimersByTimeAsync(STREAM_RECHECK_INTERVAL_MS - 1);

    expect(prisma.apiKey.findUnique).not.toHaveBeenCalled();
    expect(revoked).not.toHaveBeenCalled();
  });

  it('emits once when the device scope narrows', async () => {
    const { watch, state, logger } = setup();
    const { revoked } = await watch();

    state.permissions = ['job:read'];
    await interval();
    await interval();

    expect(revoked).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('scope of the caller changed'));
  });

  it('emits when job:read is lost', async () => {
    const { watch, state } = setup();
    const { revoked } = await watch();

    state.permissions = ['admin.servers:read'];
    await interval();

    expect(revoked).toHaveBeenCalledTimes(1);
  });

  it('emits when device:read is lost and job:read is kept', async () => {
    const { watch, state, logger } = setup();
    state.permissions = ['device:read', 'job:read'];
    const { revoked } = await watch({ organizationId: ORG_ID, canReadJobs: true, canReadDevices: true });

    await interval();
    expect(revoked).not.toHaveBeenCalled();

    state.permissions = ['job:read'];
    await interval();

    expect(revoked).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('scope of the caller changed'));
  });

  it('emits when the key row is gone and logs no key material', async () => {
    const { watch, prisma, logger } = setup();
    const { revoked } = await watch();

    prisma.apiKey.findUnique.mockResolvedValue(null);
    await interval();

    expect(revoked).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([logger.warn.mock.calls, logger.error.mock.calls])).not.toContain(KEY.id);
  });

  it('closes the stream after consecutive unexpected errors', async () => {
    const { watch, repo, logger } = setup();
    const { revoked } = await watch();

    repo.findOrganizationMember.mockRejectedValue(new Error('database unavailable'));
    await interval();
    expect(revoked).not.toHaveBeenCalled();
    await interval();

    expect(revoked).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('database unavailable'));
  });

  it('keeps the stream open across an isolated unexpected error', async () => {
    const { watch, repo } = setup();
    const { revoked } = await watch();

    repo.findOrganizationMember.mockRejectedValueOnce(new Error('database unavailable'));
    await interval();
    await interval();
    repo.findOrganizationMember.mockRejectedValueOnce(new Error('database unavailable'));
    await interval();

    expect(revoked).not.toHaveBeenCalled();
  });

  it('logs a missing key row as a warning without an error line', async () => {
    const { watch, prisma, logger } = setup();
    await watch();

    prisma.apiKey.findUnique.mockResolvedValue(null);
    await interval();

    expect(logger.warn).toHaveBeenCalledWith('API key not found');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('closes at once when a refusal is thrown', async () => {
    const { watch, repo } = setup();
    const { revoked } = await watch();

    repo.findOrganizationMember.mockResolvedValue({
      role: 'owner',
      assignedRoleId: 'role-1',
      organization: { id: ORG_ID, isInstanceOperator: true, deletedAt: new Date(), suspendedAt: null },
      user: { id: USER_ID, banned: false, banExpires: null },
    });
    await interval();

    expect(revoked).toHaveBeenCalledTimes(1);
  });

  it('runs one check at a time while a slow check is pending', async () => {
    const { watch, prisma } = setup();
    const { revoked } = await watch();
    prisma.apiKey.findUnique.mockClear();
    let release: (row: typeof keyRow) => void = () => {};
    prisma.apiKey.findUnique.mockReturnValue(new Promise<typeof keyRow>((resolve) => (release = resolve)));

    await interval();
    await interval();
    await interval();
    expect(prisma.apiKey.findUnique).toHaveBeenCalledTimes(1);

    prisma.apiKey.findUnique.mockResolvedValue(keyRow);
    release(keyRow);
    await interval();

    expect(prisma.apiKey.findUnique).toHaveBeenCalledTimes(2);
    expect(revoked).not.toHaveBeenCalled();
  });

  it('clears its timer on unsubscribe and after it emits', async () => {
    const { watch, prisma } = setup();
    const kept = await watch();
    expect(vi.getTimerCount()).toBe(1);

    kept.unsubscribe();
    expect(vi.getTimerCount()).toBe(0);

    const revokedStream = await watch();
    prisma.apiKey.findUnique.mockResolvedValue(null);
    await interval();

    expect(revokedStream.revoked).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  describe('session credential', () => {
    it('stays silent while the session row holds', async () => {
      const { watchSession, repo } = setup();
      const { revoked } = await watchSession();

      await interval();
      await interval();

      expect(repo.findSessionWithUser).toHaveBeenCalledWith('sid-1');
      expect(revoked).not.toHaveBeenCalled();
    });

    it('emits once when the session row is gone', async () => {
      const { watchSession, repo, logger } = setup();
      const { revoked } = await watchSession();

      repo.findSessionWithUser.mockResolvedValue(null);
      await interval();
      await interval();

      expect(revoked).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('the session is gone or expired'));
    });

    it('emits once when the session row has expired', async () => {
      const { watchSession, repo, logger } = setup();
      const { revoked, sessionRow } = await watchSession();

      repo.findSessionWithUser.mockResolvedValue({ ...sessionRow, expiresAt: new Date(Date.now() - 1) });
      await interval();

      expect(revoked).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('the session is gone or expired'));
    });

    it('emits once when the hostname stamp of the session no longer matches the request hostname', async () => {
      const { watchSession, repo, logger } = setup();
      const { revoked, sessionRow } = await watchSession();

      repo.findSessionWithUser.mockResolvedValue({ ...sessionRow, staffHost: true });
      await interval();

      expect(revoked).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('the session belongs to the other hostname'));
    });

    it('emits once with a warning when the member of the active organization is gone', async () => {
      const { watchSession, repo, logger } = setup();
      const { revoked } = await watchSession();

      repo.findOrganizationMember.mockResolvedValue(null);
      await interval();

      expect(revoked).toHaveBeenCalledTimes(1);
      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Unable to find a matching member record'),
      );
    });

    it('emits once with a warning when the session has no active organization', async () => {
      const { watchSession, repo, logger } = setup();
      const { revoked, sessionRow } = await watchSession();

      repo.findSessionWithUser.mockResolvedValue({ ...sessionRow, activeOrganizationId: null });
      await interval();

      expect(revoked).toHaveBeenCalledTimes(1);
      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith('Session is missing an active organization ID');
    });
  });
});
