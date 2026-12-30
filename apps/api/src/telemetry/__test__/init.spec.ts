import { initTelemetry } from '@repo/telemetry';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@repo/telemetry', () => ({ initTelemetry: vi.fn() }));

describe('hub telemetry init', () => {
  it('adds the Prisma instrumentation to the hub preset', async () => {
    await import('../init');

    const options = vi.mocked(initTelemetry).mock.calls[0]?.[0];
    const added = options?.extraInstrumentations?.() ?? [];

    expect(options?.preset).toBe('hub');
    expect(added.map((instrumentation) => instrumentation.instrumentationName)).toEqual(['@prisma/instrumentation']);
  });
});
