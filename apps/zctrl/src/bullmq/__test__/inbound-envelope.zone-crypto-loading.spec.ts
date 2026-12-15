// While zone crypto is required but not loaded, the opener must not accept what it cannot verify.
// Setup mirrors handlers-zctrl-local.spec.ts; retries use the real BullMQ Job (the test setup stubs Job and Queue).
import { UnrecoverableError, type Job, type Queue } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SealedEnvelopeService } from '../../zone-crypto/sealed-envelope.service.js';
import { resetZoneCryptoConfigForTests } from '../../zone-crypto/zone-crypto.config.js';
import { ZoneCryptoService } from '../../zone-crypto/zone-crypto.service.js';
import { BullmqProcessorService, type ProcessableJob } from '../handlers.service.js';
import { InboundEnvelopeOpenerService } from '../inbound-envelope.service.js';
import { sealZctrlLocalJob } from '../zctrl-local-sig.js';

const KEY = Buffer.alloc(32, 1);
const PLAIN = { plan_id: 'plan-1', saga_name: 'provision', device_id: 'device-1', payload: { device_id: 'device-1' } };
const ROUTING = { job_id: 'device-1-provision-plan-1', job_name: 'saga.run', queue_name: 'lifecycle' };

let logged: string[] = [];

function zoneCrypto(active: boolean): ZoneCryptoService {
  const service = new ZoneCryptoService();
  service.clear();
  if (active) {
    service.set({
      zonePriv: Buffer.alloc(32, 8),
      zonePub: Buffer.alloc(32, 2),
      hubPub: Buffer.alloc(32, 3),
      zctrlLocalRoot: KEY,
      enrolledAt: Date.now(),
    });
  }
  return service;
}

function opener(zone: ZoneCryptoService): InboundEnvelopeOpenerService {
  return new InboundEnvelopeOpenerService(
    new SealedEnvelopeService(zone),
    zone,
    { getZoneId: () => 'zone-1' },
    { error: async (message: string) => void logged.push(message) },
    'collection',
  );
}

function job(data: unknown, queueName = 'lifecycle', name = 'saga.run'): ProcessableJob<unknown> {
  return {
    id: ROUTING.job_id,
    name,
    data,
    timestamp: Date.now(),
    queue: { name: queueName, opts: {} },
    scripts: { moveToDelayed: async () => {} },
  };
}

function enrollment(on: boolean): void {
  vi.stubEnv('BROKKR_HUB_URL', on ? 'https://hub.example.test' : '');
  resetZoneCryptoConfigForTests();
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`expected an Error, got ${String(error)}`);
  }
  throw new Error('expected a rejection');
}

const queues: Queue[] = [];

async function bullmqJob(attemptsMade: number): Promise<Job> {
  const actual = await vi.importActual<typeof import('bullmq')>('bullmq');
  const queue = new actual.Queue('lifecycle');
  queues.push(queue);
  const bullJob = new actual.Job(queue, 'saga.run', {}, { attempts: 2, backoff: { type: 'exponential', delay: 2000 } });
  bullJob.attemptsMade = attemptsMade;
  return bullJob;
}

async function retryDecision(attemptsMade: number, error: Error): Promise<unknown> {
  const bullJob = await bullmqJob(attemptsMade);
  const shouldRetryJob: unknown = Reflect.get(bullJob, 'shouldRetryJob');
  if (typeof shouldRetryJob !== 'function') throw new Error('BullMQ Job.shouldRetryJob is missing');
  return Reflect.apply(shouldRetryJob, bullJob, [error]);
}

beforeEach(() => {
  logged = [];
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-30T12:00:00Z'));
});

afterEach(async () => {
  await Promise.all(queues.splice(0).map((queue) => queue.close()));
  new ZoneCryptoService().clear();
  vi.unstubAllEnvs();
  resetZoneCryptoConfigForTests();
  vi.useRealTimers();
});

describe('enrollment configured, zone crypto still loading', () => {
  beforeEach(() => enrollment(true));

  it('rejects a plaintext job on the lifecycle queue', async () => {
    const error = await rejection(opener(zoneCrypto(false)).open(job(PLAIN)));
    expect(error).toMatchObject({ name: 'ZoneCryptoNotLoadedError' });
    expect(error).not.toBeInstanceOf(UnrecoverableError);
    expect(logged).toEqual([expect.stringContaining('(reason=zone_crypto_not_loaded)')]);
  });

  it('rejects a zone-controller-local marker it cannot verify', async () => {
    const error = await rejection(opener(zoneCrypto(false)).open(job({ ...PLAIN, __bridge_local: true })));
    expect(error).toMatchObject({ name: 'ZoneCryptoNotLoadedError' });
  });

  it('rejects a zone-controller-local marker on the collection queue too', async () => {
    const error = await rejection(
      opener(zoneCrypto(false)).open(job({ devices: [], __bridge_local: true }, 'collection', 'collection.run')),
    );
    expect(error).toMatchObject({ name: 'ZoneCryptoNotLoadedError' });
  });

  it('still accepts a plaintext collection.run on the collection queue', async () => {
    await expect(opener(zoneCrypto(false)).open(job({ devices: [] }, 'collection', 'collection.run'))).resolves.toEqual(
      {
        payload: { devices: [] },
        createdAtMs: Date.now(),
        isZctrlLocal: false,
      },
    );
  });

  it('still rejects a sealed envelope as key_unknown', async () => {
    const sealed = { envelope_v: 1, aad: {}, eph_pub: '', ciphertext: '', tag: '' };
    await expect(opener(zoneCrypto(false)).open(job(sealed))).rejects.toMatchObject({
      name: 'SealKeyUnknownError',
      reason: 'key_unknown',
    });
  });

  it('is retried by BullMQ within the job attempt budget, never treated as unrecoverable', async () => {
    const error = await rejection(opener(zoneCrypto(false)).open(job(PLAIN)));
    await expect(retryDecision(0, error)).resolves.toEqual([true, 2000]);
    await expect(retryDecision(1, error)).resolves.toEqual([false, 0]);
    await expect(retryDecision(0, new UnrecoverableError('x'))).resolves.toEqual([false, 0]);
  });

  it('stops processing before any handler runs', async () => {
    const handler = vi.fn(async () => 'ran');
    const processor = new BullmqProcessorService({ 'saga.run': handler }, opener(zoneCrypto(false)));
    await expect(processor.process(job(PLAIN), 'token')).rejects.toMatchObject({ name: 'ZoneCryptoNotLoadedError' });
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('enrollment configured, zone crypto loaded', () => {
  beforeEach(() => enrollment(true));

  it('rejects a plaintext job as plaintext_after_activation', async () => {
    await expect(opener(zoneCrypto(true)).open(job(PLAIN))).rejects.toMatchObject({
      name: 'PlaintextAfterActivationError',
    });
  });

  it('accepts a signed zone-controller-local job', async () => {
    const signed = sealZctrlLocalJob(KEY, PLAIN, ROUTING);
    await expect(opener(zoneCrypto(true)).open(job(signed))).resolves.toEqual({
      payload: PLAIN,
      createdAtMs: Date.now(),
      isZctrlLocal: true,
    });
  });
});

describe('enrollment off', () => {
  beforeEach(() => enrollment(false));

  it('accepts a plaintext job and an unsigned zone-controller-local marker', async () => {
    await expect(opener(zoneCrypto(false)).open(job(PLAIN))).resolves.toMatchObject({
      payload: PLAIN,
      isZctrlLocal: false,
    });
    await expect(opener(zoneCrypto(false)).open(job({ ...PLAIN, __bridge_local: true }))).resolves.toMatchObject({
      isZctrlLocal: true,
    });
  });
});
