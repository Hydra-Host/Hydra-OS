import {
  type HydraOsEventHandler,
  type HydraOsEventName,
  PLUGIN_EVENT_BUS,
  PLUGIN_PRISMA_CLIENT,
  type PluginEventBus,
} from '@hydrahost/plugin-sdk';
import { Test } from '@nestjs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ZoneAclEventSubscriber } from '../zone-acl-event-subscriber';
import { ZoneAclProvisionerService } from '../zone-acl-provisioner.service';

type ZoneEvent =
  | 'zone.registration-approved'
  | 'zone.deactivated'
  | 'organization.suspended'
  | 'organization.unsuspended';

function isZoneEvent(event: HydraOsEventName): event is ZoneEvent {
  return (
    event === 'zone.registration-approved' ||
    event === 'zone.deactivated' ||
    event === 'organization.suspended' ||
    event === 'organization.unsuspended'
  );
}

function makeBus() {
  const unsubs: ReturnType<typeof vi.fn>[] = [];
  const registered = new Map<ZoneEvent, HydraOsEventHandler<ZoneEvent>>();
  const on: PluginEventBus['on'] = vi.fn((event, handler) => {
    if (isZoneEvent(event)) registered.set(event, handler);
    const off = vi.fn();
    unsubs.push(off);
    return off;
  });
  const bus: PluginEventBus = { emit: vi.fn(), on, off: vi.fn() };

  function handlerFor(event: ZoneEvent): HydraOsEventHandler<ZoneEvent> {
    const handler = registered.get(event);
    if (!handler) throw new Error(`no handler registered for ${event}`);
    return handler;
  }

  return { bus, unsubs, handlerFor };
}

function makeProvisioner() {
  return {
    listExistingZoneAcls: vi.fn().mockResolvedValue(new Map()),
    provisionZone: vi.fn().mockResolvedValue('created'),
    deactivateZone: vi.fn().mockResolvedValue(undefined),
  };
}

function makeDb(suspended = true) {
  return {
    zone: {
      findUnique: vi.fn().mockResolvedValue({
        deletedAt: null,
        organization: { suspendedAt: suspended ? new Date() : null },
      }),
    },
  };
}

async function makeSubscriber(
  bus: PluginEventBus,
  provisioner: ReturnType<typeof makeProvisioner>,
  db: ReturnType<typeof makeDb> = makeDb(),
) {
  const moduleRef = await Test.createTestingModule({
    providers: [
      ZoneAclEventSubscriber,
      { provide: ZoneAclProvisionerService, useValue: provisioner },
      { provide: PLUGIN_EVENT_BUS, useValue: bus },
      { provide: PLUGIN_PRISMA_CLIENT, useValue: db },
    ],
  }).compile();
  return moduleRef.get(ZoneAclEventSubscriber);
}

describe('ZoneAclEventSubscriber', () => {
  beforeEach(() => vi.clearAllMocks());

  it('routes zone.registration-approved to provisionZone and zone.deactivated to deactivateZone', async () => {
    const { bus, handlerFor } = makeBus();
    const provisioner = makeProvisioner();
    const subscriber = await makeSubscriber(bus, provisioner);

    subscriber.onModuleInit();
    await handlerFor('zone.registration-approved')({ id: 'z1' });
    await handlerFor('zone.deactivated')({ id: 'z2' });

    expect(provisioner.listExistingZoneAcls).toHaveBeenCalledOnce();
    expect(provisioner.provisionZone).toHaveBeenCalledExactlyOnceWith('z1', undefined);
    expect(provisioner.deactivateZone).toHaveBeenCalledExactlyOnceWith('z2');
  });

  it('subscribes to no zone.created event', async () => {
    const { bus } = makeBus();
    const subscriber = await makeSubscriber(bus, makeProvisioner());

    subscriber.onModuleInit();

    expect(vi.mocked(bus.on).mock.calls.map(([event]) => event)).toEqual([
      'zone.registration-approved',
      'zone.deactivated',
      'organization.suspended',
      'organization.unsuspended',
    ]);
  });

  it('looks up an existing ACL for the zone and adopts it instead of failing on a duplicate name', async () => {
    const { bus, handlerFor } = makeBus();
    const provisioner = makeProvisioner();
    const existing = { userId: 30, roleId: 20, ruleId: 10 };
    provisioner.listExistingZoneAcls.mockResolvedValue(new Map([['z1', existing]]));
    const subscriber = await makeSubscriber(bus, provisioner);

    subscriber.onModuleInit();
    await handlerFor('zone.registration-approved')({ id: 'z1' });

    expect(provisioner.provisionZone).toHaveBeenCalledExactlyOnceWith('z1', existing);
  });

  it('catches and logs a throwing provisioner rather than propagating to the bus', async () => {
    const { bus, handlerFor } = makeBus();
    const provisioner = makeProvisioner();
    provisioner.provisionZone.mockRejectedValueOnce(new Error('rediscloud unreachable'));
    provisioner.deactivateZone.mockRejectedValueOnce(new Error('rediscloud unreachable'));
    const subscriber = await makeSubscriber(bus, provisioner);
    const errorSpy = vi.spyOn(subscriber['logger'], 'error').mockImplementation(() => undefined);

    subscriber.onModuleInit();

    await expect(handlerFor('zone.registration-approved')({ id: 'z1' })).resolves.toBeUndefined();
    await expect(handlerFor('zone.deactivated')({ id: 'z1' })).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalledTimes(2);
    expect(errorSpy.mock.calls[0]?.[0]).toContain('rediscloud unreachable');
  });

  it('deactivates each zone of a suspended organization', async () => {
    const { bus, handlerFor } = makeBus();
    const provisioner = makeProvisioner();
    provisioner.deactivateZone.mockRejectedValueOnce(new Error('rediscloud unreachable'));
    const subscriber = await makeSubscriber(bus, provisioner);
    const errorSpy = vi.spyOn(subscriber['logger'], 'error').mockImplementation(() => undefined);

    subscriber.onModuleInit();
    await handlerFor('organization.suspended')({ id: 'org-1', zoneIds: ['z1', 'z2'] });

    expect(provisioner.deactivateZone).toHaveBeenCalledTimes(2);
    expect(provisioner.deactivateZone).toHaveBeenNthCalledWith(1, 'z1');
    expect(provisioner.deactivateZone).toHaveBeenNthCalledWith(2, 'z2');
    expect(errorSpy).toHaveBeenCalledOnce();
  });

  it('does not deactivate a zone whose organization is no longer suspended', async () => {
    const { bus, handlerFor } = makeBus();
    const provisioner = makeProvisioner();
    const subscriber = await makeSubscriber(bus, provisioner, makeDb(false));

    subscriber.onModuleInit();
    await handlerFor('organization.suspended')({ id: 'org-1', zoneIds: ['z1'] });

    expect(provisioner.deactivateZone).not.toHaveBeenCalled();
  });

  it('provisions each zone of an unsuspended organization', async () => {
    const { bus, handlerFor } = makeBus();
    const provisioner = makeProvisioner();
    const existing = { userId: 30, roleId: 20, ruleId: 10 };
    provisioner.listExistingZoneAcls.mockResolvedValue(new Map([['z2', existing]]));
    provisioner.provisionZone.mockRejectedValueOnce(new Error('rediscloud unreachable'));
    const subscriber = await makeSubscriber(bus, provisioner, makeDb(false));
    const errorSpy = vi.spyOn(subscriber['logger'], 'error').mockImplementation(() => undefined);

    subscriber.onModuleInit();
    await handlerFor('organization.unsuspended')({ id: 'org-1', zoneIds: ['z1', 'z2'] });

    expect(provisioner.listExistingZoneAcls).toHaveBeenCalledOnce();
    expect(provisioner.provisionZone).toHaveBeenNthCalledWith(1, 'z1', undefined);
    expect(provisioner.provisionZone).toHaveBeenNthCalledWith(2, 'z2', existing);
    expect(errorSpy).toHaveBeenCalledOnce();
  });

  it('does not provision a zone whose organization is suspended again', async () => {
    const { bus, handlerFor } = makeBus();
    const provisioner = makeProvisioner();
    const subscriber = await makeSubscriber(bus, provisioner, makeDb(true));

    subscriber.onModuleInit();
    await handlerFor('organization.unsuspended')({ id: 'org-1', zoneIds: ['z1'] });

    expect(provisioner.provisionZone).not.toHaveBeenCalled();
  });

  it('invokes every unsubscribe on destroy and clears its registry', async () => {
    const { bus, unsubs } = makeBus();
    const provisioner = makeProvisioner();
    const subscriber = await makeSubscriber(bus, provisioner);

    subscriber.onModuleInit();
    subscriber.onModuleDestroy();

    expect(unsubs).toHaveLength(4);
    for (const off of unsubs) expect(off).toHaveBeenCalledOnce();

    subscriber.onModuleDestroy();
    for (const off of unsubs) expect(off).toHaveBeenCalledOnce();
  });
});
