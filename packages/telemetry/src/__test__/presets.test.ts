import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TelemetryInstrumentation, TelemetryPreset } from '../sdk';

async function instrumentationNames(preset: TelemetryPreset): Promise<string[]> {
  vi.resetModules();
  const nodeSdkCtor = vi.fn(function mockNodeSdk(_options: { instrumentations: TelemetryInstrumentation[] }) {
    return { start: () => {}, shutdown: () => Promise.resolve() };
  });
  vi.doMock('@opentelemetry/sdk-node', () => ({ NodeSDK: nodeSdkCtor }));
  const { startSdk } = await import('../sdk.js');
  startSdk({ serviceName: 'svc', exporter: 'console', preset });
  const instrumentations = nodeSdkCtor.mock.calls[0]?.[0].instrumentations ?? [];
  return instrumentations.map((instrumentation) => instrumentation.instrumentationName).sort();
}

describe('preset instrumentations', () => {
  beforeEach(() => {
    for (const key of ['OTEL_METRICS_EXPORTER', 'OTEL_LOGS_EXPORTER', 'OTEL_TRACES_SAMPLER', 'OTEL_TRACES_SAMPLER_ARG']) {
      vi.stubEnv(key, undefined);
    }
  });

  afterEach(() => {
    vi.doUnmock('@opentelemetry/sdk-node');
    vi.unstubAllEnvs();
  });

  it('fastify-pg instruments HTTP, Fastify, pg, undici and the Node runtime only', async () => {
    expect(await instrumentationNames('fastify-pg')).toEqual(
      [
        '@fastify/otel',
        '@opentelemetry/instrumentation-http',
        '@opentelemetry/instrumentation-pg',
        '@opentelemetry/instrumentation-runtime-node',
        '@opentelemetry/instrumentation-undici',
      ].sort(),
    );
  });

  it('hub brings no Prisma instrumentation of its own', async () => {
    expect(await instrumentationNames('hub')).not.toContain('@prisma/instrumentation');
  });
});
