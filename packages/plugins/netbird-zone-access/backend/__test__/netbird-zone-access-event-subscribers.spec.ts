import type { HydraOsEventHandler, HydraOsEventMap, HydraOsEventName, PluginEventBus } from '@hydrahost/plugin-sdk';
import { Logger } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { NetbirdZoneAccessEventSubscribers, type ZoneReconciler } from '../netbird-zone-access-event-subscribers';
import { ACTIVE_ZONE_ID, DELETED_ZONE_ID, planModeHarness } from './plan-mode.harness';

class FakeEventBus implements PluginEventBus {
  private readonly handlers = new Map<HydraOsEventName, Array<(payload: unknown) => void | Promise<void>>>();

  async emit<E extends HydraOsEventName>(event: E, payload: HydraOsEventMap[E]): Promise<void> {
    await Promise.all((this.handlers.get(event) ?? []).map((invoke) => invoke(payload)));
  }

  on<E extends HydraOsEventName>(event: E, handler: HydraOsEventHandler<E>): () => void {
    const invoke = (payload: unknown): void | Promise<void> => handler(payload as HydraOsEventMap[E]);
    const list = this.handlers.get(event) ?? [];
    list.push(invoke);
    this.handlers.set(event, list);
    return () =>
      this.handlers.set(
        event,
        (this.handlers.get(event) ?? []).filter((fn) => fn !== invoke),
      );
  }

  off(): void {}
}

function makeSubscriber() {
  const bus = new FakeEventBus();
  const reconciler: ZoneReconciler = { reconcileZone: vi.fn() };
  const subscriber = new NetbirdZoneAccessEventSubscribers(bus, reconciler);
  return { bus, reconciler, subscriber };
}

describe('NetbirdZoneAccessEventSubscribers', () => {
  let bus: FakeEventBus;
  let reconciler: ZoneReconciler;
  let subscriber: NetbirdZoneAccessEventSubscribers;

  beforeEach(() => {
    ({ bus, reconciler, subscriber } = makeSubscriber());
    subscriber.onModuleInit();
  });

  it('reconciles the zone on zone.created', async () => {
    await bus.emit('zone.created', { id: 'zone-1', name: 'Zone One', networkType: 'PUBLIC' });
    expect(reconciler.reconcileZone).toHaveBeenCalledWith('zone-1');
  });

  it('reconciles the zone as soon as its zone controllers in maintenance change, not at the nightly pass', async () => {
    await bus.emit('zctrl.maintenance.changed', { zoneId: 'zone-4' });
    expect(reconciler.reconcileZone).toHaveBeenCalledWith('zone-4');
  });

  it('hands zone.deactivated to the reconciler, which revokes the grants and tears a soft-deleted zone down', async () => {
    await bus.emit('zone.deactivated', { id: 'zone-2' });
    expect(reconciler.reconcileZone).toHaveBeenCalledWith('zone-2');
  });

  it('logs a failed teardown on zone.deactivated without rethrowing', async () => {
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    vi.mocked(reconciler.reconcileZone).mockRejectedValueOnce(new Error('netbird down'));

    await expect(bus.emit('zone.deactivated', { id: 'zone-5' })).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to tear down zone zone-5'));
    errorSpy.mockRestore();
  });

  it('reconciles the zone on zone.registration-approved', async () => {
    await bus.emit('zone.registration-approved', { id: 'zone-6' });
    expect(reconciler.reconcileZone).toHaveBeenCalledExactlyOnceWith('zone-6');
  });

  it('logs a failed reconcile on zone.registration-approved without rethrowing', async () => {
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    vi.mocked(reconciler.reconcileZone).mockRejectedValueOnce(new Error('netbird down'));

    await expect(bus.emit('zone.registration-approved', { id: 'zone-7' })).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to reconcile approved zone zone-7'));
    errorSpy.mockRestore();
  });

  it('isolates handler failures and logs them', async () => {
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    vi.mocked(reconciler.reconcileZone).mockRejectedValueOnce(new Error('boom'));

    await expect(
      bus.emit('zone.created', { id: 'zone-3', name: 'Zone Three', networkType: 'PRIVATE' }),
    ).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('zone-3'));
    errorSpy.mockRestore();
  });

  it('plans both events in plan mode with no write to NetBird or the database', async () => {
    const harness = planModeHarness();
    const planningBus = new FakeEventBus();
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const planning = new NetbirdZoneAccessEventSubscribers(planningBus, harness.reconciler);
    planning.onModuleInit();

    await planningBus.emit('zone.created', { id: ACTIVE_ZONE_ID, name: 'zone-a', networkType: 'FLAT' });
    await planningBus.emit('zone.deactivated', { id: DELETED_ZONE_ID });

    expect(error).not.toHaveBeenCalled();
    expect(harness.netbirdWrites).toEqual([]);
    expect(harness.dbWrites).toEqual([]);
    expect(harness.netbirdReads).toContain('/api/groups');
    error.mockRestore();
  });

  it('releases every subscription on destroy', async () => {
    subscriber.onModuleDestroy();
    await bus.emit('zone.created', { id: 'zone-4', name: 'Zone Four', networkType: 'PUBLIC' });
    await bus.emit('zone.deactivated', { id: 'zone-4' });
    await bus.emit('zone.registration-approved', { id: 'zone-4' });
    expect(reconciler.reconcileZone).not.toHaveBeenCalled();
  });
});
