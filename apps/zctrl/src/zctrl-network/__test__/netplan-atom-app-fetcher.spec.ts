// Pins the getAtom traffic of NetplanAtomService for one fake cache, enqueuer and leader-config zctrl id.
// It runs over an ATOM_FETCHER closure shaped like app.module's realAtomFetcherProvider; fake timers only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZodType, type ZodTypeDef } from 'zod';

import {
  getAtom,
  type AtomCache,
  type EnqueueRenderRequest,
  type EnqueueRenderRequestParams,
} from '../../device-record/atom/atom-fetcher';
import { getLeaderConfig, resetLeaderConfigForTests } from '../../leader-election/leader-election.config';
import { NetplanAtomService, type AtomFetcher } from '../netplan-atom.service';

const ZCTRL_ID = 'zctrl-pin-a';
const DEVICE_ID = 'abcdef00-1111-2222-3333-444455556666';
const ATOM_KEY = `device:${DEVICE_ID}:config:netplan:live`;
const JOB_ID = 'job-pin-7';
const YAML = 'network:\n  version: 2\n';

interface Harness {
  cache: AtomCache;
  enqueue: EnqueueRenderRequest;
  gets: Array<[string, string | undefined]>;
  deletes: Array<[string, string | undefined]>;
  renders: EnqueueRenderRequestParams[];
}

interface LiveNetplanSource {
  getLiveNetplan(deviceId: string, options?: { jobId?: string; timeoutS?: number }): Promise<string | null>;
}

interface HarnessScript {
  reads?: Array<string | null>;
  getError?: Error;
  sent?: boolean;
  enqueueError?: Error;
}

function okEnvelope(value: unknown): string {
  return JSON.stringify({ status: 'ok', value, written_at: 1, request_id: null });
}

function failedEnvelope(): string {
  return JSON.stringify({ status: 'failed', reason: 'device not found', written_at: 1, request_id: null });
}

function makeHarness(script: HarnessScript = {}): Harness {
  const reads = [...(script.reads ?? [])];
  const gets: Harness['gets'] = [];
  const deletes: Harness['deletes'] = [];
  const renders: EnqueueRenderRequestParams[] = [];
  const cache: AtomCache = {
    get: async (key, jobId) => {
      gets.push([key, jobId]);
      if (script.getError !== undefined) throw script.getError;
      return reads.length > 0 ? (reads.shift() ?? null) : null;
    },
    delete: async (key, jobId) => {
      deletes.push([key, jobId]);
      return 1;
    },
  };
  const enqueue: EnqueueRenderRequest = async (params) => {
    renders.push(params);
    if (script.enqueueError !== undefined) throw script.enqueueError;
    return script.sent ?? true;
  };
  return { cache, enqueue, gets, deletes, renders };
}

function isZodType<T>(schema: { parse(input: unknown): T }): schema is ZodType<T, ZodTypeDef, unknown> {
  return schema instanceof ZodType;
}

function appModuleAtomFetcher(cache: AtomCache, enqueueRenderRequest: EnqueueRenderRequest): AtomFetcher {
  return {
    getAtom: <T>(args: {
      domain: string;
      entityId: string;
      atomKey: string;
      valueSchema: { parse(input: unknown): T };
      timeoutS?: number;
      jobId?: string;
    }) => {
      const valueSchema = args.valueSchema;
      if (!isZodType(valueSchema)) throw new TypeError('valueSchema is not a zod schema');
      return getAtom({
        cache,
        enqueueRenderRequest,
        zctrlId: getLeaderConfig().instanceId,
        domain: args.domain,
        entityId: args.entityId,
        atomKey: args.atomKey,
        valueSchema,
        timeoutS: args.timeoutS,
        jobId: args.jobId,
      });
    },
  };
}

const drivers: Array<{ name: string; build: (harness: Harness) => LiveNetplanSource }> = [
  {
    name: 'NetplanAtomService over the app.module ATOM_FETCHER',
    build: (h) => new NetplanAtomService(appModuleAtomFetcher(h.cache, h.enqueue)),
  },
];

async function settledWithin<T>(promise: Promise<T>, ms: number): Promise<boolean> {
  let settled = false;
  const markSettled = (): void => {
    settled = true;
  };
  void promise.then(markSettled, markSettled);
  await vi.advanceTimersByTimeAsync(ms);
  return settled;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('BRIDGE_HOSTNAME', ZCTRL_ID);
  resetLeaderConfigForTests();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetLeaderConfigForTests();
});

describe('leader-config zctrl id', () => {
  it('is memoized on first read, so a value captured once equals every later per-call read', () => {
    const captured = getLeaderConfig().instanceId;
    vi.stubEnv('BRIDGE_HOSTNAME', 'zctrl-pin-b');
    expect(getLeaderConfig().instanceId).toBe(captured);
    expect(captured).toBe(ZCTRL_ID);
  });
});

describe.each(drivers)('$name', ({ build }) => {
  it('returns the cached yaml and reads only the live netplan key', async () => {
    const h = makeHarness({ reads: [okEnvelope({ yaml: YAML })] });
    await expect(build(h).getLiveNetplan(DEVICE_ID, { jobId: JOB_ID })).resolves.toBe(YAML);
    expect(h.gets).toEqual([[ATOM_KEY, JOB_ID]]);
    expect(h.renders).toEqual([]);
    expect(h.deletes).toEqual([]);
  });

  it('on a miss enqueues one netplan render for the device and zctrl id, then returns the polled yaml', async () => {
    const h = makeHarness({ reads: [null, null, okEnvelope({ yaml: YAML })] });
    const pending = build(h).getLiveNetplan(DEVICE_ID, { jobId: JOB_ID });
    await vi.advanceTimersByTimeAsync(2000);
    await expect(pending).resolves.toBe(YAML);
    expect(h.renders).toEqual([
      {
        requestId: expect.any(String),
        domain: 'netplan',
        entityId: DEVICE_ID,
        params: null,
        zctrlId: ZCTRL_ID,
        reason: 'missing',
      },
    ]);
    expect(h.gets).toEqual([
      [ATOM_KEY, JOB_ID],
      [ATOM_KEY, JOB_ID],
      [ATOM_KEY, JOB_ID],
    ]);
  });

  it('returns null on a negative-cache hit without a render', async () => {
    const h = makeHarness({ reads: [failedEnvelope()] });
    await expect(build(h).getLiveNetplan(DEVICE_ID, { jobId: JOB_ID })).resolves.toBeNull();
    expect(h.renders).toEqual([]);
  });

  it('returns null when the render request is not sent', async () => {
    const h = makeHarness({ sent: false });
    await expect(build(h).getLiveNetplan(DEVICE_ID, { jobId: JOB_ID })).resolves.toBeNull();
    expect(h.renders).toHaveLength(1);
    expect(h.gets).toEqual([[ATOM_KEY, JOB_ID]]);
  });

  it('times out to null after the default 300 s and not before', async () => {
    const h = makeHarness();
    const pending = build(h).getLiveNetplan(DEVICE_ID, { jobId: JOB_ID });
    expect(await settledWithin(pending, 299_999)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBeNull();
    expect(h.renders).toHaveLength(1);
    expect(h.gets).toHaveLength(301);
  });

  it('honours an explicit timeoutS', async () => {
    const h = makeHarness();
    const pending = build(h).getLiveNetplan(DEVICE_ID, { jobId: JOB_ID, timeoutS: 30 });
    expect(await settledWithin(pending, 29_999)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBeNull();
    expect(h.gets).toHaveLength(31);
  });

  it('defaults the job id to the empty string', async () => {
    const h = makeHarness({ reads: [okEnvelope({ yaml: YAML })] });
    await expect(build(h).getLiveNetplan(DEVICE_ID)).resolves.toBe(YAML);
    expect(h.gets).toEqual([[ATOM_KEY, '']]);
  });

  it('deletes a schema-invalid atom, re-renders it and returns null when the render is still invalid', async () => {
    const invalid = okEnvelope({ yaml: '' });
    const h = makeHarness({ reads: [invalid, null, invalid] });
    const pending = build(h).getLiveNetplan(DEVICE_ID, { jobId: JOB_ID });
    await vi.advanceTimersByTimeAsync(2000);
    await expect(pending).resolves.toBeNull();
    expect(h.deletes).toEqual([[ATOM_KEY, JOB_ID]]);
    expect(h.renders).toHaveLength(1);
    expect(h.gets).toHaveLength(3);
  });

  it('propagates a cache read error unchanged', async () => {
    const failure = new Error('redis down');
    const h = makeHarness({ getError: failure });
    await expect(build(h).getLiveNetplan(DEVICE_ID, { jobId: JOB_ID })).rejects.toBe(failure);
    expect(h.renders).toEqual([]);
  });

  it('propagates an enqueue error unchanged', async () => {
    const failure = new Error('queue down');
    const h = makeHarness({ enqueueError: failure });
    await expect(build(h).getLiveNetplan(DEVICE_ID, { jobId: JOB_ID })).rejects.toBe(failure);
  });
});
