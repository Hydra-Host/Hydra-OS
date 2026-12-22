// BootRecordService writes the boot record of this process at start, refreshes it each minute, removes the
// records of dead processes and removes its own record at shutdown.
import { Test } from '@nestjs/testing';
import { hostname } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BootRecordService } from '../boot-record.service';
import { PLUGIN_LAYER_STORE } from '../plugin-layer-store';
import { InMemoryPluginLayerStore } from './in-memory-plugin-layer-store';

const registry = vi.hoisted((): { management: string; revision: number | undefined } => ({
  management: 'full',
  revision: 4,
}));

vi.mock('@hydrahost/plugins-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@hydrahost/plugins-config')>();
  return {
    ...actual,
    get pluginManagement() {
      return registry.management;
    },
    get databaseLayerRevision() {
      return registry.revision;
    },
  };
});

const DEAD_PID = 424242;
const START = new Date('2026-12-10T12:00:00Z');
const ALL = Number.MAX_SAFE_INTEGER;
const WINDOW = 3 * 60_000;
const ID = `${hostname()}:${process.pid}:${START.toISOString()}`;

async function setup() {
  const store = new InMemoryPluginLayerStore();
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const moduleRef = await Test.createTestingModule({
    providers: [
      BootRecordService,
      { provide: PLUGIN_LAYER_STORE, useValue: store },
      { provide: `LoggerService${BootRecordService.name}`, useValue: logger },
    ],
  }).compile();
  return { service: moduleRef.get(BootRecordService), store, logger };
}

async function boot(service: BootRecordService) {
  service.onApplicationBootstrap();
  await vi.advanceTimersByTimeAsync(0);
}

function deadPid(): number {
  const kill = vi.spyOn(process, 'kill');
  kill.mockImplementation((pid) => {
    if (pid === DEAD_PID) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    return true;
  });
  return DEAD_PID;
}

describe('BootRecordService', () => {
  beforeEach(() => {
    registry.management = 'full';
    registry.revision = 4;
    vi.useFakeTimers({ now: START });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('writes one record with the identity of the process and the booted revision', async () => {
    const { service, store } = await setup();

    await boot(service);

    expect(await store.liveBootRecords(ALL)).toEqual([
      {
        id: ID,
        hostname: hostname(),
        pid: process.pid,
        revision: 4,
        recovery: null,
        startedAt: START,
        lastSeenAt: START,
      },
    ]);
    await service.onModuleDestroy();
  });

  it.each([
    ['off', undefined, 'off'],
    ['7', 7, '7'],
  ])('records the recovery switch %s', async (value, revision, recovery) => {
    vi.stubEnv('HYDRAOS_PLUGIN_DB_LAYER', value);
    registry.revision = revision;
    const { service, store } = await setup();

    await boot(service);

    expect(await store.liveBootRecords(ALL)).toMatchObject([{ revision: revision ?? null, recovery }]);
    await service.onModuleDestroy();
  });

  it('does not wait for the store at boot', async () => {
    const { service, store } = await setup();
    vi.spyOn(store, 'upsertBootRecord').mockReturnValue(new Promise(() => undefined));

    expect(service.onApplicationBootstrap()).toBeUndefined();
  });

  it('refreshes the same record each minute, so it stays live past the window', async () => {
    const { service, store } = await setup();
    await boot(service);

    await vi.advanceTimersByTimeAsync(WINDOW + 60_000);

    expect(await store.liveBootRecords(WINDOW)).toMatchObject([
      { id: ID, startedAt: START, lastSeenAt: new Date(START.getTime() + WINDOW + 60_000) },
    ]);
    await service.onModuleDestroy();
  });

  it('removes its record at shutdown and writes no more', async () => {
    const { service, store } = await setup();
    await boot(service);

    await service.onModuleDestroy();
    await vi.advanceTimersByTimeAsync(120_000);

    expect(await store.liveBootRecords(ALL)).toEqual([]);
  });

  it('waits for a refresh that runs at shutdown, so the record does not come back', async () => {
    const { service, store } = await setup();
    await boot(service);
    const upsert = store.upsertBootRecord.bind(store);
    vi.spyOn(store, 'upsertBootRecord').mockImplementation(async (record) => {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      await upsert(record);
    });
    await vi.advanceTimersByTimeAsync(60_000);

    const closed = service.onModuleDestroy();
    await vi.advanceTimersByTimeAsync(1_000);
    await closed;

    expect(await store.liveBootRecords(ALL)).toEqual([]);
  });

  it('removes at boot the records of this host whose process is gone, and keeps the others', async () => {
    const { service, store } = await setup();
    const earlier = { revision: 3, recovery: null, startedAt: new Date('2026-12-10T08:00:00Z') };
    await store.upsertBootRecord({ ...earlier, id: 'crashed', hostname: hostname(), pid: deadPid() });
    await store.upsertBootRecord({ ...earlier, id: 'sibling', hostname: hostname(), pid: process.ppid });
    await store.upsertBootRecord({ ...earlier, id: 'other-host', hostname: 'hub-b', pid: DEAD_PID });

    await boot(service);

    expect((await store.liveBootRecords(ALL)).map((record) => record.id).sort()).toEqual(
      [ID, 'other-host', 'sibling'].sort(),
    );
    await service.onModuleDestroy();
  });

  it('prunes at a refresh the records that no process refreshed for three minutes', async () => {
    const { service, store } = await setup();
    const earlier = { revision: 3, recovery: null, startedAt: new Date('2026-12-10T08:00:00Z') };
    await store.upsertBootRecord({ ...earlier, id: 'other-host', hostname: 'hub-b', pid: 1 });
    await boot(service);

    await vi.advanceTimersByTimeAsync(WINDOW);
    expect(await store.liveBootRecords(ALL)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(60_000);

    expect((await store.liveBootRecords(ALL)).map((record) => record.id)).toEqual([ID]);
    await service.onModuleDestroy();
  });

  it('logs a failed write and keeps the hub running', async () => {
    const { service, store, logger } = await setup();
    vi.spyOn(store, 'upsertBootRecord').mockRejectedValue(new Error('connection refused'));

    await boot(service);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith('Plugin config boot record was not written: connection refused');
    await service.onModuleDestroy();
  });

  it('logs a failed removal at shutdown and does not throw', async () => {
    const { service, store, logger } = await setup();
    await boot(service);
    vi.spyOn(store, 'deleteBootRecords').mockRejectedValue(new Error('pool ended'));

    await expect(service.onModuleDestroy()).resolves.toBeUndefined();

    expect(logger.warn).toHaveBeenCalledExactlyOnceWith('Plugin config boot record was not removed: pool ended');
  });

  it('writes nothing when management is off', async () => {
    registry.management = 'off';
    const { service, store } = await setup();

    await boot(service);
    await vi.advanceTimersByTimeAsync(120_000);
    await service.onModuleDestroy();

    expect(await store.liveBootRecords(ALL)).toEqual([]);
  });
});
