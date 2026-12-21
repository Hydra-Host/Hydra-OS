// proves that the suspension events and the sweep converge the Redis ACL user of each zone to the suspension state in the database.
import type { HydraOsEventHandler, HydraOsEventName, PluginEventBus } from '@hydrahost/plugin-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OrganizationSuspensionSubscriber } from '../organization-suspension.subscriber';

type SuspensionEvent = 'organization.suspended' | 'organization.unsuspended';

function isSuspensionEvent(event: HydraOsEventName): event is SuspensionEvent {
  return event === 'organization.suspended' || event === 'organization.unsuspended';
}

function makeSubscriber(options: { enabled?: boolean } = {}) {
  const handlers = new Map<SuspensionEvent, HydraOsEventHandler<SuspensionEvent>>();
  const on: PluginEventBus['on'] = vi.fn((event, handler) => {
    if (isSuspensionEvent(event)) handlers.set(event, handler);
    return vi.fn();
  });
  const eventBus: PluginEventBus = { emit: vi.fn(), on, off: vi.fn() };
  const zoneRedisAcl = {
    enabled: options.enabled ?? true,
    deleteUser: vi.fn().mockResolvedValue(undefined),
    restoreUserFromDb: vi.fn().mockResolvedValue(undefined),
  };
  const tx = { $queryRaw: vi.fn() };
  const prisma = {
    zone: { findMany: vi.fn().mockResolvedValue([]) },
    $transaction: vi.fn(),
  };
  prisma.$transaction.mockImplementation(async (cb: (client: typeof tx) => Promise<unknown>) => cb(tx));
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const subscriber = new OrganizationSuspensionSubscriber(eventBus, zoneRedisAcl as never, prisma as never, logger as never);
  subscriber.onModuleInit();

  function handlerFor(event: SuspensionEvent): HydraOsEventHandler<SuspensionEvent> {
    const handler = handlers.get(event);
    if (!handler) throw new Error(`no handler registered for ${event}`);
    return handler;
  }

  return { subscriber, handlerFor, zoneRedisAcl, tx, prisma, logger };
}

const SUSPENDED_ROW = [{ suspendedAt: new Date() }];
const LIVE_ROW = [{ suspendedAt: null }];

describe('OrganizationSuspensionSubscriber', () => {
  beforeEach(() => vi.clearAllMocks());

  it('does nothing when Redis ACL management is off', async () => {
    const { handlerFor, subscriber, zoneRedisAcl, prisma } = makeSubscriber({ enabled: false });

    await handlerFor('organization.suspended')({ id: 'org-1', zoneIds: ['z1'] });
    await handlerFor('organization.unsuspended')({ id: 'org-1', zoneIds: ['z1'] });
    await subscriber.sweepSuspendedZones();

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.zone.findMany).not.toHaveBeenCalled();
    expect(zoneRedisAcl.deleteUser).not.toHaveBeenCalled();
    expect(zoneRedisAcl.restoreUserFromDb).not.toHaveBeenCalled();
  });

  it('deletes the Redis user of each zone on organization.suspended', async () => {
    const { handlerFor, tx, zoneRedisAcl } = makeSubscriber();
    tx.$queryRaw.mockResolvedValue(SUSPENDED_ROW);

    await handlerFor('organization.suspended')({ id: 'org-1', zoneIds: ['z1', 'z2'] });

    expect(zoneRedisAcl.deleteUser).toHaveBeenCalledTimes(2);
    expect(zoneRedisAcl.deleteUser).toHaveBeenCalledWith('z1');
    expect(zoneRedisAcl.deleteUser).toHaveBeenCalledWith('z2');
  });

  it('restores each user from the stored hash on organization.unsuspended', async () => {
    const { handlerFor, tx, zoneRedisAcl } = makeSubscriber();
    tx.$queryRaw.mockResolvedValue(LIVE_ROW);

    await handlerFor('organization.unsuspended')({ id: 'org-1', zoneIds: ['z1'] });

    expect(zoneRedisAcl.restoreUserFromDb).toHaveBeenCalledWith('z1');
    expect(zoneRedisAcl.deleteUser).not.toHaveBeenCalled();
  });

  it('acts on the database state and not on the event name', async () => {
    const { handlerFor, tx, zoneRedisAcl } = makeSubscriber();
    tx.$queryRaw.mockResolvedValue(LIVE_ROW);

    await handlerFor('organization.suspended')({ id: 'org-1', zoneIds: ['z1'] });

    expect(zoneRedisAcl.restoreUserFromDb).toHaveBeenCalledWith('z1');
    expect(zoneRedisAcl.deleteUser).not.toHaveBeenCalled();
  });

  it('makes no Redis call for a zone that no longer exists', async () => {
    const { handlerFor, tx, zoneRedisAcl } = makeSubscriber();
    tx.$queryRaw.mockResolvedValue([]);

    await handlerFor('organization.suspended')({ id: 'org-1', zoneIds: ['z1'] });

    expect(zoneRedisAcl.deleteUser).not.toHaveBeenCalled();
    expect(zoneRedisAcl.restoreUserFromDb).not.toHaveBeenCalled();
  });

  it('logs and continues when one zone fails', async () => {
    const { handlerFor, tx, zoneRedisAcl, logger } = makeSubscriber();
    tx.$queryRaw.mockResolvedValue(SUSPENDED_ROW);
    zoneRedisAcl.deleteUser.mockRejectedValueOnce(new Error('redis down'));

    await handlerFor('organization.suspended')({ id: 'org-1', zoneIds: ['z1', 'z2'] });

    expect(zoneRedisAcl.deleteUser).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledOnce();
    expect(logger.error.mock.calls[0]?.[0]).toContain('z1');
  });

  it('the sweep deletes the user of a suspended zone that no event named', async () => {
    const { subscriber, tx, prisma, zoneRedisAcl } = makeSubscriber();
    prisma.zone.findMany.mockResolvedValue([{ id: 'z1' }, { id: 'z2' }]);
    tx.$queryRaw.mockResolvedValue(SUSPENDED_ROW);

    await subscriber.sweepSuspendedZones();

    expect(prisma.zone.findMany).toHaveBeenCalledWith({
      where: { deletedAt: null, organization: { suspendedAt: { not: null } } },
      select: { id: true },
    });
    expect(zoneRedisAcl.deleteUser).toHaveBeenCalledWith('z1');
    expect(zoneRedisAcl.deleteUser).toHaveBeenCalledWith('z2');
  });

  it('the sweep skips a run while the previous one is in flight', async () => {
    const { subscriber, prisma, logger } = makeSubscriber();
    let release: (rows: Array<{ id: string }>) => void = () => undefined;
    prisma.zone.findMany.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));

    const first = subscriber.sweepSuspendedZones();
    await subscriber.sweepSuspendedZones();
    release([]);
    await first;

    expect(prisma.zone.findMany).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledOnce();
  });

  it('the sweep logs and continues when one zone fails', async () => {
    const { subscriber, tx, prisma, zoneRedisAcl, logger } = makeSubscriber();
    prisma.zone.findMany.mockResolvedValue([{ id: 'z1' }, { id: 'z2' }]);
    tx.$queryRaw.mockResolvedValue(SUSPENDED_ROW);
    zoneRedisAcl.deleteUser.mockRejectedValueOnce(new Error('redis down'));

    await subscriber.sweepSuspendedZones();

    expect(zoneRedisAcl.deleteUser).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledOnce();
  });
});
