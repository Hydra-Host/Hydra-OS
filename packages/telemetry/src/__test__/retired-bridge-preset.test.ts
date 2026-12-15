// Pins the one-release compatibility promise: the `bridge` preset stays valid and instruments
// exactly what the `zctrl` preset instruments. Dropping `bridge` or diverging the two fails here.
import { describe, expect, it } from 'vitest';

import type { TelemetryPreset } from '../sdk';

type Instrumentation = object;

// The four vars startSdk sets, plus the endpoint for hygiene and parity with sdk.test.ts. That file also
// scrubs the per-signal protocol/endpoint keys and OTEL_METRIC_EXPORT_INTERVAL, which matter on its 'otlp' path.
const OTEL_KEYS = [
  'OTEL_METRICS_EXPORTER',
  'OTEL_LOGS_EXPORTER',
  'OTEL_TRACES_SAMPLER',
  'OTEL_TRACES_SAMPLER_ARG',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
];

async function instrumentationsFor(preset: TelemetryPreset): Promise<string[]> {
  const { vi } = await import('vitest');
  vi.resetModules();
  const nodeSdkCtor = vi.fn(function mockNodeSdk(_options: { instrumentations?: Instrumentation[] }) {
    return { start: () => undefined, shutdown: () => Promise.resolve() };
  });
  vi.doMock('@opentelemetry/sdk-node', () => ({ NodeSDK: nodeSdkCtor }));
  const saved: Record<string, string | undefined> = {};
  for (const key of OTEL_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  try {
    const sdkModule = await import('../sdk.js');
    sdkModule.startSdk({ serviceName: 'svc', exporter: 'console', preset });
    const options = nodeSdkCtor.mock.calls[0]?.[0];
    if (!options) throw new Error('expected startSdk to construct NodeSDK');
    return (options.instrumentations ?? []).map((instrumentation) => instrumentation.constructor.name);
  } finally {
    vi.doUnmock('@opentelemetry/sdk-node');
    for (const key of OTEL_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

describe('retired bridge preset', () => {
  it('instruments the same libraries under both names', async () => {
    const retired = await instrumentationsFor('bridge');
    const canonical = await instrumentationsFor('zctrl');
    expect(canonical).toEqual(retired);
  });

  it('keeps the zone controller instrumentation distinct from the hub suite', async () => {
    const hub = await instrumentationsFor('hub');
    const canonical = await instrumentationsFor('zctrl');
    expect(canonical.length).toBeGreaterThan(0);
    expect(canonical).not.toEqual(hub);
  });

  it('leaves the OTEL_* env it touched as it found it', async () => {
    // sentinels, not a before/after snapshot: a leak from an earlier test in this file would
    // otherwise become the baseline this test compares against.
    const ambient: Record<string, string | undefined> = {};
    for (const key of OTEL_KEYS) {
      ambient[key] = process.env[key];
      process.env[key] = `sentinel-${key}`;
    }
    try {
      await instrumentationsFor('zctrl');
      for (const key of OTEL_KEYS) expect(process.env[key]).toBe(`sentinel-${key}`);
    } finally {
      for (const key of OTEL_KEYS) {
        if (ambient[key] === undefined) delete process.env[key];
        else process.env[key] = ambient[key];
      }
    }
  });
});
