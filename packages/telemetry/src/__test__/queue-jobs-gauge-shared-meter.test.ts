// Two registerQueueJobsGauge calls on one real MeterProvider meter, as the hub makes them (zone queues and results
// inbox): what the SDK exports, and what it warns about, for a shared, a differing and an overlapping registration.
import { type DiagLogger, diag, DiagLogLevel } from '@opentelemetry/api';
import { DataPointType, MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type QueueJobsSource, registerQueueJobsGauge } from '../queue-jobs-gauge';

class CollectingReader extends MetricReader {
  protected async onShutdown(): Promise<void> {}
  protected async onForceFlush(): Promise<void> {}
}

const counts = (waiting: number): QueueJobsSource => ({
  getJobCounts: async () => ({ waiting, active: 0, failed: 0, delayed: 0 }),
});

async function collect(reader: MetricReader) {
  const { resourceMetrics, errors } = await reader.collect();
  const metrics = resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics);
  return {
    errors,
    streams: metrics.map((metric) => ({ name: metric.descriptor.name, description: metric.descriptor.description })),
    waiting: metrics.flatMap((metric) =>
      metric.dataPointType === DataPointType.GAUGE
        ? metric.dataPoints
            .filter((point) => point.attributes.state === 'waiting')
            .map((point) => [point.attributes.queue, point.value])
        : [],
    ),
  };
}

describe('registerQueueJobsGauge called twice on one meter', () => {
  const providers: MeterProvider[] = [];
  const warn = vi.fn();
  const diagLogger: DiagLogger = { error: vi.fn(), warn, info: vi.fn(), debug: vi.fn(), verbose: vi.fn() };

  afterEach(async () => {
    diag.disable();
    warn.mockReset();
    await Promise.all(providers.splice(0).map((provider) => provider.shutdown()));
  });

  function setup() {
    diag.setLogger(diagLogger, DiagLogLevel.WARN);
    const reader = new CollectingReader();
    const provider = new MeterProvider({ readers: [reader] });
    providers.push(provider);
    return { meter: provider.getMeter('brokkr-hub'), reader };
  }

  it('exports one brokkr.queue.jobs stream fed by both registrations and warns about nothing', async () => {
    const { meter, reader } = setup();
    registerQueueJobsGauge({ meter, description: 'd', sources: () => [['zone:a', counts(1)]], onReadError: vi.fn() });
    registerQueueJobsGauge({
      meter,
      description: 'd',
      sources: () => [['results:inbox', counts(2)]],
      onReadError: vi.fn(),
    });

    const { errors, streams, waiting } = await collect(reader);

    expect(errors).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    expect(streams).toEqual([{ name: 'brokkr.queue.jobs', description: 'd' }]);
    expect(waiting).toEqual([
      ['zone:a', 1],
      ['results:inbox', 2],
    ]);
  });

  it('keeps the other registration reporting after one unregisters', async () => {
    const { meter, reader } = setup();
    const zones = registerQueueJobsGauge({
      meter,
      description: 'd',
      sources: () => [['zone:a', counts(1)]],
      onReadError: vi.fn(),
    });
    registerQueueJobsGauge({
      meter,
      description: 'd',
      sources: () => [['results:inbox', counts(2)]],
      onReadError: vi.fn(),
    });

    zones.unregister();

    expect((await collect(reader)).waiting).toEqual([['results:inbox', 2]]);
  });

  it('warns about a differing description and exports the longer one', async () => {
    const { meter, reader } = setup();
    registerQueueJobsGauge({ meter, description: 'd', sources: () => [['zone:a', counts(1)]], onReadError: vi.fn() });
    registerQueueJobsGauge({
      meter,
      description: 'longer',
      sources: () => [['results:inbox', counts(2)]],
      onReadError: vi.fn(),
    });

    const { streams } = await collect(reader);

    expect(warn).toHaveBeenCalledOnce();
    expect(streams).toEqual([{ name: 'brokkr.queue.jobs', description: 'longer' }]);
  });

  it('reads a source shared by both registrations twice and exports one series for it', async () => {
    const { meter, reader } = setup();
    const getJobCounts = vi.fn(counts(2).getJobCounts);
    registerQueueJobsGauge({
      meter,
      description: 'd',
      sources: () => [['results:inbox', { getJobCounts }]],
      onReadError: vi.fn(),
    });
    registerQueueJobsGauge({
      meter,
      description: 'd',
      sources: () => [['results:inbox', { getJobCounts }]],
      onReadError: vi.fn(),
    });

    const { waiting } = await collect(reader);

    expect(getJobCounts).toHaveBeenCalledTimes(2);
    expect(waiting).toEqual([['results:inbox', 2]]);
  });
});
