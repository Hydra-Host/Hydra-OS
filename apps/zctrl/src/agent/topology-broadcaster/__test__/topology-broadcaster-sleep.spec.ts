// TopologyBroadcasterService poll sleep: prompt stop, no pending timer, idempotent stop, no growth, stopped fast paths.
// Fake timers; the abortable sleep is wrapped in a spy so calls are observable.
import { getEventListeners } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { track } from '../../../__test__/track-settled.js';
import { sleep } from '../../../common/async/abortable.js';
import { TopologyBroadcasterService } from '../topology-broadcaster.service';
import type {
  ConnectionRegistryPort,
  PeerAnchorPort,
  SessionHandle,
  TopologyBroadcasterLogger,
  ZctrlRegistryReaderPort,
  ZctrlSnapshot,
} from '../topology-broadcaster.types';

vi.mock('../../../common/async/abortable.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../common/async/abortable.js')>();
  return { ...actual, sleep: vi.fn(actual.sleep) };
});

const sleepSpy = vi.mocked(sleep);

const POLL_INTERVAL_MS = 30_000;

const emptyRegistry: ConnectionRegistryPort = {
  snapshotSessionHandles: async (): Promise<readonly SessionHandle[]> => [],
};

const nullAnchor: PeerAnchorPort = { resolve: async () => null };

class CountingReader implements ZctrlRegistryReaderPort {
  ticks = 0;
  onTick: () => void = () => undefined;
  async getAllZctrlHostnames(_jobId: string): Promise<readonly string[]> {
    this.ticks += 1;
    this.onTick();
    return ['zctrl-a'];
  }
  async getZctrlRegistrySnapshot(_jobId: string): Promise<ZctrlSnapshot> {
    return [];
  }
}

function makeLogger(): TopologyBroadcasterLogger & { infos: string[] } {
  const infos: string[] = [];
  return {
    infos,
    debug: () => undefined,
    info: (message: string) => {
      infos.push(message);
    },
    warning: () => undefined,
  };
}

function buildService(
  reader: ZctrlRegistryReaderPort,
  logger: TopologyBroadcasterLogger = makeLogger(),
  pollIntervalMs = POLL_INTERVAL_MS,
): TopologyBroadcasterService {
  return new TopologyBroadcasterService(
    emptyRegistry,
    reader,
    nullAnchor,
    { externalPort: 443 },
    logger,
    pollIntervalMs,
  );
}

function abortListeners(service: TopologyBroadcasterService): number {
  const values: unknown[] = Object.values(service);
  let total = 0;
  for (const value of values) {
    if (value instanceof AbortController) total += getEventListeners(value.signal, 'abort').length;
  }
  return total;
}

beforeEach(() => {
  vi.useFakeTimers();
  sleepSpy.mockClear();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('TopologyBroadcasterService poll sleep', () => {
  it('stop during the poll sleep resolves runForever without the interval elapsing', async () => {
    const reader = new CountingReader();
    const service = buildService(reader);
    const running = track(service.runForever('job-1'));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reader.ticks).toBe(1);

    service.stop();
    await vi.advanceTimersByTimeAsync(0);

    expect(running.settled()).toBe(true);
    expect(reader.ticks).toBe(1);
  });

  it('stop clears the pending poll timer', async () => {
    const service = buildService(new CountingReader());
    const running = service.runForever('job-1');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(vi.getTimerCount()).toBe(1);

    service.stop();
    await vi.advanceTimersByTimeAsync(0);
    await running;

    expect(vi.getTimerCount()).toBe(0);
    expect(abortListeners(service)).toBe(0);
  });

  it('repeated stops are safe and leave nothing pending', async () => {
    const reader = new CountingReader();
    const service = buildService(reader);
    const running = track(service.runForever('job-1'));
    await vi.advanceTimersByTimeAsync(1_000);

    service.stop();
    service.stop();
    await vi.advanceTimersByTimeAsync(0);
    service.stop();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

    expect(running.settled()).toBe(true);
    expect(reader.ticks).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(abortListeners(service)).toBe(0);
  });

  it('retains no listeners or timers across many iterations', async () => {
    const reader = new CountingReader();
    const service = buildService(reader, makeLogger(), 1_000);
    const listenerSamples: number[] = [];
    const timerSamples: number[] = [];
    reader.onTick = () => {
      listenerSamples.push(abortListeners(service));
      timerSamples.push(vi.getTimerCount());
    };
    const running = service.runForever('job-1');
    await vi.advanceTimersByTimeAsync(50 * 1_000);

    expect(reader.ticks).toBe(51);
    expect(new Set(listenerSamples)).toEqual(new Set([0]));
    expect(new Set(timerSamples).size).toBe(1);

    await vi.advanceTimersByTimeAsync(500);
    expect(abortListeners(service)).toBe(1);
    service.stop();
    await running;
    expect(abortListeners(service)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a service stopped before runForever polls nothing and schedules no sleep', async () => {
    const reader = new CountingReader();
    const logger = makeLogger();
    const service = buildService(reader, logger);
    service.stop();

    await service.runForever('job-1');

    expect(reader.ticks).toBe(0);
    expect(sleepSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(logger.infos).toEqual(['topology broadcaster started']);
  });

  it('a stop during a poll ends the loop without scheduling a sleep', async () => {
    const reader = new CountingReader();
    const service = buildService(reader);
    reader.onTick = () => service.stop();

    await service.runForever('job-1');

    expect(reader.ticks).toBe(1);
    expect(sleepSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
