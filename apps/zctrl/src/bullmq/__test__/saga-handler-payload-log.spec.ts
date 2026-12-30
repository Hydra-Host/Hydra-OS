// Proves what the saga handler writes to its payload debug line: string values are screened and
// only schema-accepted keys appear. Setup: a handler with fake plan manager and a capturing logger.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { redactPayloadForLog } from '../redact.js';
import type { ProcessableJob } from '../handlers.service.js';
import { SagaJobHandler, type SagaPlanManagerLike } from '../saga.handler.js';

const URL_MARKER = 'UrlPwMarker91';
const TOKEN_MARKER = 'TokenMarker92';
const BEARER_MARKER = 'BearerMarker93.abc-def';
const DROPPED_MARKER = 'DroppedKeyMarker94';

function makeJob(payload: Record<string, unknown>): ProcessableJob<Record<string, unknown>> {
  return {
    id: 'job-1',
    name: 'saga.run',
    data: { plan_id: 'plan-1', saga_name: 'power_status', payload },
    queue: { name: 'lifecycle' },
    scripts: { moveToDelayed: async () => {} },
  };
}

function runWith(schema: z.ZodTypeAny, payload: Record<string, unknown>): Promise<string[]> {
  const lines: string[] = [];
  const planManager: SagaPlanManagerLike = {
    start: async () => {},
    getPlan: async () => ({ plan_id: 'plan-1' }),
    failPlan: async () => {},
    createPlanFromSaga: async () => ({}),
    backfillOriginalPayload: async () => {},
  };
  const handler = new SagaJobHandler(
    { acquireLock: async () => null, releaseLock: async () => true, renewLockIfOwner: async () => true },
    planManager,
    { execute: async () => ({ status: 'completed' }) },
    { getSagaDef: (sagaName) => ({ name: sagaName, payloadSchema: schema, steps: [] }) },
    { bullmqQueueName: 'lifecycle', deviceLockTimeoutSeconds: 60, deviceLockRenewIntervalSeconds: 20 },
    { clearCooldownAndEnqueue: async () => {} },
    {
      debug: async (message: string) => {
        lines.push(message);
      },
      info: async () => {},
      warning: async () => {},
      error: async () => {},
    },
  );
  return handler.handle(makeJob(payload)).then(() => lines);
}

describe('saga payload debug line', () => {
  it('masks a URL password, a token= value and a bearer string under harmless keys', async () => {
    const lines = await runWith(z.record(z.unknown()), {
      device_id: 'device-1',
      ipxe_url: `https://user:${URL_MARKER}@host/boot.ipxe?token=${TOKEN_MARKER}`,
      notes: [`Authorization header was Bearer ${BEARER_MARKER}`],
    });
    const line = lines.find((l) => l.includes('payload:'));
    expect(line).toBeDefined();
    expect(line).not.toContain(URL_MARKER);
    expect(line).not.toContain(TOKEN_MARKER);
    expect(line).not.toContain(BEARER_MARKER);
    expect(line).toContain('device-1');
    expect(line).toContain('host/boot.ipxe');
  });

  it('omits a key the schema drops', async () => {
    const lines = await runWith(z.object({ device_id: z.string() }), {
      device_id: 'device-1',
      extra_field: DROPPED_MARKER,
    });
    const line = lines.find((l) => l.includes('payload:'));
    expect(line).toContain('device-1');
    expect(line).not.toContain(DROPPED_MARKER);
  });
});

describe('redactPayloadForLog string values', () => {
  it('screens strings inside arrays and nested objects', () => {
    const out = JSON.stringify(
      redactPayloadForLog({
        a: { b: [`https://u:${URL_MARKER}@h/x`, { c: `fetch?token=${TOKEN_MARKER}` }] },
      }),
    );
    expect(out).not.toContain(URL_MARKER);
    expect(out).not.toContain(TOKEN_MARKER);
  });

  it('keeps ordinary strings readable', () => {
    expect(redactPayloadForLog({ hostname: 'n42', url: 'https://hub.example/boot.ipxe' })).toEqual({
      hostname: 'n42',
      url: 'https://hub.example/boot.ipxe',
    });
  });

  it.each([
    ['a SAS signature', 'https://acct.blob.core.windows.net/c/boot.ipxe?sv=2022&sp=r&sig=UrlMark1', 'UrlMark1'],
    ['a pwd parameter', 'https://h/boot.ipxe?user=root&pwd=UrlMark2', 'UrlMark2'],
    ['a pass parameter', 'https://h/boot.ipxe?pass=UrlMark3', 'UrlMark3'],
    ['a key parameter', 'https://h/boot.ipxe?key=UrlMark4', 'UrlMark4'],
    ['a signature that precedes the credential', 'https://h/b?X-Amz-Signature=UrlMark5&X-Amz-Credential=c', 'UrlMark5'],
    ['an empty username', 'https://:UrlMark6@h/boot.ipxe', 'UrlMark6'],
    ['a raw @ in the password', 'https://u:ab@UrlMark7@h/boot.ipxe', 'UrlMark7'],
    ['a jwt parameter', 'https://h/boot.ipxe?jwt=UrlMark9', 'UrlMark9'],
    ['an hmac parameter', 'https://h/boot.ipxe?hmac=UrlMark10', 'UrlMark10'],
    ['a session parameter', 'https://h/boot.ipxe?session=UrlMark11', 'UrlMark11'],
    ['a code parameter', 'https://h/boot.ipxe?code=UrlMark12', 'UrlMark12'],
    ['a url inside prose', 'fetching https://u:UrlMark8@h/boot.ipxe now', 'UrlMark8'],
  ])('masks %s', (_name, url, marker) => {
    const out = JSON.stringify(redactPayloadForLog({ ipxe_url: url }));
    expect(out).not.toContain(marker);
    expect(out).toContain('h');
  });

  it('keeps the host, path and ordinary parameters of a masked url', () => {
    expect(redactPayloadForLog({ u: 'https://h.example/boot.ipxe?sv=1&sig=S&arch=x64' })).toEqual({
      u: 'https://h.example/boot.ipxe?sv=1&sig=***&arch=x64',
    });
    expect(redactPayloadForLog({ u: 'https://u:ab@at@h.example/p' })).toEqual({ u: 'https://***@h.example/p' });
  });

  it('screens a long unbroken alphanumeric string in linear time', () => {
    const long = 'a'.repeat(64_000);
    const started = performance.now();
    expect(redactPayloadForLog({ blob: long })).toEqual({ blob: long });
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('screens a url with a long run of separators in linear time', () => {
    const url = `https://h/x?${'?'.repeat(64_000)}`;
    const started = performance.now();
    expect(redactPayloadForLog({ u: url })).toEqual({ u: url });
    expect(performance.now() - started).toBeLessThan(500);
  });
});
