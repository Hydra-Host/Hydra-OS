// proves that containUser bans a user and the service users of the user inside the organizations of the user,
// disables their keys and deletes their sessions. The client is a hand-written fake of the four delegates.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BULK_BAN_ACTIVITY_NOT_RECORDED_MESSAGE,
  BULK_BAN_FAILED_MESSAGE,
  containUser,
  containUsers,
  containmentAuditDetail,
  groupSessionTokensByOwner,
  type ContainedUser,
  type ContainmentClient,
} from '../account-containment.ts';
import { OPERATOR_AUTOMATION_USER_EMAIL, SEEDED_SERVICE_USER_EMAILS } from '../seeded-service-users.ts';
import { SERVICE_USER_PLATFORM_DISABLED_REASON } from '../service-user-ban-reasons.ts';

const fake = {
  user: { findUnique: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
  member: { findMany: vi.fn() },
  apiKey: { findMany: vi.fn(), updateMany: vi.fn() },
  session: { findMany: vi.fn(), deleteMany: vi.fn() },
};

// @ts-expect-error test double for the Prisma transaction client
const client: ContainmentClient = fake;

const input = { userId: 'u1', banReason: 'abuse', banExpires: null };

beforeEach(() => {
  vi.clearAllMocks();
  fake.user.findUnique.mockResolvedValue({ id: 'u1', email: 'ada@example.com' });
  fake.user.findMany.mockResolvedValue([]);
  fake.user.updateMany.mockResolvedValue({ count: 1 });
  fake.member.findMany.mockResolvedValue([{ organizationId: 'o1' }]);
  fake.apiKey.findMany.mockResolvedValue([]);
  fake.apiKey.updateMany.mockResolvedValue({ count: 0 });
  fake.session.findMany.mockResolvedValue([]);
  fake.session.deleteMany.mockResolvedValue({ count: 0 });
});

function expectNoWrites() {
  expect(fake.user.updateMany).not.toHaveBeenCalled();
  expect(fake.apiKey.updateMany).not.toHaveBeenCalled();
  expect(fake.session.deleteMany).not.toHaveBeenCalled();
  expect(fake.member.findMany).not.toHaveBeenCalled();
}

function contained(overrides: Partial<ContainedUser> = {}): ContainedUser {
  return {
    outcome: 'contained',
    sessionTokens: [],
    apiKeyIds: [],
    serviceUserIds: [],
    skippedServiceUserIds: [],
    unattributedServiceUserIds: [],
    ...overrides,
  };
}

describe('containUser', () => {
  it('returns not_found and writes nothing when the user does not exist', async () => {
    fake.user.findUnique.mockResolvedValue(null);

    await expect(containUser(client, input)).resolves.toMatchObject({ outcome: 'not_found' });

    expectNoWrites();
  });

  it('refuses a seeded automation user', async () => {
    fake.user.findUnique.mockResolvedValue({ id: 'u1', email: OPERATOR_AUTOMATION_USER_EMAIL });

    await expect(containUser(client, input)).resolves.toMatchObject({ outcome: 'seeded_refused' });

    expectNoWrites();
  });

  it('bans a user of any kind', async () => {
    await containUser(client, input);

    expect(fake.user.updateMany).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: { banned: true, banReason: 'abuse', banExpires: null },
    });
  });

  it('bans the service users that the user created in an organization of the user', async () => {
    fake.user.findMany.mockResolvedValueOnce([{ id: 's1', members: [{ organizationId: 'o1' }] }]);

    const result = await containUser(client, input);

    expect(fake.user.findMany).toHaveBeenCalledWith({
      where: { kind: 'Service', createdByUserId: 'u1' },
      select: { id: true, members: { where: { deletedAt: null }, select: { organizationId: true } } },
    });
    expect(fake.user.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['s1'] } },
      data: { banned: true, banReason: SERVICE_USER_PLATFORM_DISABLED_REASON, banExpires: null },
    });
    expect(result.serviceUserIds).toEqual(['s1']);
  });

  it('does not ban a service user that the user created in an organization where the user is not a member', async () => {
    fake.user.findMany.mockResolvedValueOnce([{ id: 's2', members: [{ organizationId: 'o9' }] }]);

    const result = await containUser(client, input);

    expect(result.serviceUserIds).toEqual([]);
    expect(result.skippedServiceUserIds).toEqual(['s2']);
    expect(fake.user.updateMany).toHaveBeenCalledTimes(1);
    expect(fake.apiKey.findMany).toHaveBeenCalledWith({
      where: { userId: { in: ['u1'] }, enabled: true },
      select: { id: true },
    });
    expect(fake.session.deleteMany).toHaveBeenCalledWith({ where: { userId: { in: ['u1'] } } });
  });

  it('reports the service users with no creator in the organizations of the user', async () => {
    fake.user.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'x1' }, { id: 'x2' }]);

    const result = await containUser(client, input);

    expect(fake.user.findMany).toHaveBeenCalledWith({
      where: {
        kind: 'Service',
        createdByUserId: null,
        email: { notIn: [...SEEDED_SERVICE_USER_EMAILS] },
        members: { some: { deletedAt: null, organizationId: { in: ['o1'] } } },
      },
      select: { id: true },
    });
    expect(result.unattributedServiceUserIds).toEqual(['x1', 'x2']);
    expect(fake.user.updateMany).toHaveBeenCalledTimes(1);
  });

  it('disables the enabled keys of the user and of the cascaded service users by id', async () => {
    fake.user.findMany.mockResolvedValueOnce([{ id: 's1', members: [{ organizationId: 'o1' }] }]);
    fake.apiKey.findMany.mockResolvedValue([{ id: 'k1' }, { id: 'k2' }]);

    const result = await containUser(client, input);

    expect(fake.apiKey.findMany).toHaveBeenCalledWith({
      where: { userId: { in: ['u1', 's1'] }, enabled: true },
      select: { id: true },
    });
    expect(fake.apiKey.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['k1', 'k2'] } },
      data: { enabled: false },
    });
    expect(result.apiKeyIds).toEqual(['k1', 'k2']);
  });

  it('deletes the sessions and returns their tokens', async () => {
    const rows = [
      { userId: 'u1', token: 't1' },
      { userId: 's1', token: 't2' },
    ];
    fake.user.findMany.mockResolvedValueOnce([{ id: 's1', members: [{ organizationId: 'o1' }] }]);
    fake.session.findMany.mockResolvedValue(rows);

    const result = await containUser(client, input);

    expect(fake.session.deleteMany).toHaveBeenCalledWith({ where: { userId: { in: ['u1', 's1'] } } });
    expect(result.sessionTokens).toEqual(rows);
  });

  it('skips the unattributed lookup when the user has no live membership', async () => {
    fake.member.findMany.mockResolvedValue([]);
    fake.user.findMany.mockResolvedValueOnce([{ id: 's1', members: [{ organizationId: 'o1' }] }]);

    const result = await containUser(client, input);

    expect(fake.user.findMany).toHaveBeenCalledTimes(1);
    expect(result.unattributedServiceUserIds).toEqual([]);
    expect(result.skippedServiceUserIds).toEqual(['s1']);
    expect(result.serviceUserIds).toEqual([]);
  });
});

describe('groupSessionTokensByOwner', () => {
  it('groups the tokens of several owners and keeps their order', () => {
    const grouped = groupSessionTokensByOwner([
      { userId: 'u1', token: 't1' },
      { userId: 's1', token: 't2' },
      { userId: 'u1', token: 't3' },
    ]);

    expect([...grouped]).toEqual([
      ['u1', ['t1', 't3']],
      ['s1', ['t2']],
    ]);
  });
});

describe('containmentAuditDetail', () => {
  const base = contained({
    sessionTokens: [{ userId: 'u1', token: 't1' }],
    apiKeyIds: ['k1'],
    serviceUserIds: ['s1'],
    skippedServiceUserIds: ['s2'],
    unattributedServiceUserIds: ['s3'],
  });
  const banExpires = new Date('2030-01-01T00:00:00.000Z');

  it('lists the cascade and adds bulk only for a bulk ban', () => {
    expect(containmentAuditDetail(base, { banReason: 'abuse', banExpires, bulk: false })).toEqual({
      reason: 'abuse',
      banExpires: '2030-01-01T00:00:00.000Z',
      sessionsRevoked: 1,
      apiKeyIds: ['k1'],
      serviceUsersBanned: ['s1'],
      serviceUsersSkipped: ['s2'],
      serviceUsersUnattributed: ['s3'],
    });
    expect(containmentAuditDetail(base, { banReason: null, banExpires: null, bulk: true })).toMatchObject({
      reason: null,
      banExpires: null,
      bulk: true,
    });
  });
});

describe('containUsers', () => {
  it('maps each outcome and runs afterContained only for a contained user', async () => {
    const outcomes = [
      contained({ skippedServiceUserIds: ['s2'], unattributedServiceUserIds: ['s3'] }),
      contained({ outcome: 'not_found' }),
      contained({ outcome: 'seeded_refused' }),
    ];
    const afterContained = vi.fn().mockResolvedValue(undefined);
    const onError = vi.fn();

    const results = await containUsers(['a', 'b', 'c'], {
      contain: async (userId) => outcomes['abc'.indexOf(userId)]!,
      afterContained,
      onError,
    });

    expect(results).toEqual([
      { userId: 'a', outcome: 'banned', message: null, skippedServiceUserIds: ['s2'], unattributedServiceUserIds: ['s3'] },
      { userId: 'b', outcome: 'not_found', message: null, skippedServiceUserIds: [], unattributedServiceUserIds: [] },
      { userId: 'c', outcome: 'refused', message: null, skippedServiceUserIds: [], unattributedServiceUserIds: [] },
    ]);
    expect(afterContained).toHaveBeenCalledTimes(1);
    expect(afterContained).toHaveBeenCalledWith('a', outcomes[0]);
    expect(onError).not.toHaveBeenCalled();
  });

  it('reports failed with the fixed message and onError contain when contain rejects, then continues', async () => {
    const cause = new Error('connect ECONNREFUSED db-internal.example:5432');
    const onError = vi.fn();
    const afterContained = vi.fn().mockResolvedValue(undefined);
    const contain = vi.fn().mockRejectedValueOnce(cause).mockResolvedValueOnce(contained());

    const results = await containUsers(['a', 'b'], { contain, afterContained, onError });

    expect(results[0]).toEqual({
      userId: 'a',
      outcome: 'failed',
      message: BULK_BAN_FAILED_MESSAGE,
      skippedServiceUserIds: [],
      unattributedServiceUserIds: [],
    });
    expect(results[1]).toMatchObject({ userId: 'b', outcome: 'banned' });
    expect(onError).toHaveBeenCalledWith('a', cause, 'contain');
    expect(afterContained).toHaveBeenCalledTimes(1);
  });

  it('keeps banned with the real lists and onError after when afterContained rejects', async () => {
    const cause = new Error('activity table unavailable');
    const onError = vi.fn();

    const results = await containUsers(['a'], {
      contain: async () => contained({ skippedServiceUserIds: ['s2'], unattributedServiceUserIds: ['s3'] }),
      afterContained: async () => {
        throw cause;
      },
      onError,
    });

    expect(results).toEqual([
      {
        userId: 'a',
        outcome: 'banned',
        message: BULK_BAN_ACTIVITY_NOT_RECORDED_MESSAGE,
        skippedServiceUserIds: ['s2'],
        unattributedServiceUserIds: ['s3'],
      },
    ]);
    expect(onError).toHaveBeenCalledWith('a', cause, 'after');
  });
});
