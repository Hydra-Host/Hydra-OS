// registerQueueJobsGauge against a real MeterProvider (instrument identity, series, lifecycle) and against a recording
// meter (read concurrency and observation order).
import type { Attributes, ObservableCallback } from '@opentelemetry/api';
import { DataPointType, MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type QueueJobsSource, QUEUE_JOB_STATES, QUEUE_JOBS_METRIC, registerQueueJobsGauge } from '../queue-jobs-gauge';

class CollectingReader extends MetricReader {
  protected async onShutdown(): Promise<void> {}
  protected async onForceFlush(): Promise<void> {}
}

const counts = (waiting: number, active = 0, failed = 0, delayed = 0) => ({ waiting, active, failed, delayed });
const source = (result: Record<string, number>): QueueJobsSource => ({ getJobCounts: async () => result });

class CountingQueue implements QueueJobsSource {
  constructor(private readonly waiting: number) {}

  async getJobCounts(): Promise<Record<string, number>> {
    return counts(this.waiting);
  }
}

function realMeter(scope: string) {
  const reader = new CollectingReader();
  const provider = new MeterProvider({ readers: [reader] });
  return { meter: provider.getMeter(scope), reader, provider };
}

async function collect(reader: MetricReader) {
  const { resourceMetrics, errors } = await reader.collect();
  const series = resourceMetrics.scopeMetrics.flatMap((scope) =>
    scope.metrics.flatMap((metric) =>
      metric.dataPointType === DataPointType.GAUGE
        ? metric.dataPoints.map((point) => ({
            scope: scope.scope.name,
            name: metric.descriptor.name,
            description: metric.descriptor.description,
            value: point.value,
            attributes: point.attributes,
          }))
        : [],
    ),
  );
  return { series, errors };
}

describe('registerQueueJobsGauge', () => {
  const providers: MeterProvider[] = [];
  afterEach(async () => {
    await Promise.all(providers.splice(0).map((provider) => provider.shutdown()));
  });

  function setup(scope = 'brokkr-bridge') {
    const real = realMeter(scope);
    providers.push(real.provider);
    return real;
  }

  it('reports brokkr.queue.jobs on the injected meter, one series per queue and job state', async () => {
    const { meter, reader } = setup();
    registerQueueJobsGauge({
      meter,
      description: 'BullMQ job counts seen by this zone controller, by queue and state',
      sources: () => [['lifecycle', source(counts(2, 1, 0, 3))]],
      onReadError: vi.fn(),
    });

    const { series, errors } = await collect(reader);

    expect(errors).toEqual([]);
    expect(QUEUE_JOBS_METRIC).toBe('brokkr.queue.jobs');
    expect(series).toEqual(
      [
        ['waiting', 2],
        ['active', 1],
        ['failed', 0],
        ['delayed', 3],
      ].map(([state, value]) => ({
        scope: 'brokkr-bridge',
        name: 'brokkr.queue.jobs',
        description: 'BullMQ job counts seen by this zone controller, by queue and state',
        value,
        attributes: { queue: 'lifecycle', state },
      })),
    );
  });

  it('asks each source for exactly the four job states and reads a missing state as 0', async () => {
    const { meter, reader } = setup();
    const getJobCounts = vi.fn(async () => ({ waiting: 4 }));
    registerQueueJobsGauge({
      meter,
      description: 'd',
      sources: () => [['inbox', { getJobCounts }]],
      onReadError: vi.fn(),
    });

    const { series } = await collect(reader);

    expect(QUEUE_JOB_STATES).toEqual(['waiting', 'active', 'failed', 'delayed']);
    expect(getJobCounts).toHaveBeenCalledExactlyOnceWith('waiting', 'active', 'failed', 'delayed');
    expect(series.map((point) => [point.attributes.state, point.value])).toEqual([
      ['waiting', 4],
      ['active', 0],
      ['failed', 0],
      ['delayed', 0],
    ]);
  });

  it('reports a failing source once and keeps the healthy ones', async () => {
    const { meter, reader } = setup();
    const failure = new Error('connection closed');
    const onReadError = vi.fn();
    registerQueueJobsGauge({
      meter,
      description: 'd',
      sources: () => [
        ['inbox', { getJobCounts: () => Promise.reject(failure) }],
        ['lifecycle', source(counts(5))],
      ],
      onReadError,
    });

    const { series, errors } = await collect(reader);

    expect(errors).toEqual([]);
    expect(onReadError).toHaveBeenCalledExactlyOnceWith('inbox', failure);
    expect(series).toHaveLength(4);
    expect(series.every((point) => point.attributes.queue === 'lifecycle')).toBe(true);
  });

  it('isolates a source that throws before returning a promise', async () => {
    const { meter, reader } = setup();
    const failure = new Error('not connected');
    const onReadError = vi.fn();
    registerQueueJobsGauge({
      meter,
      description: 'd',
      sources: () => [
        [
          'inbox',
          {
            getJobCounts: () => {
              throw failure;
            },
          },
        ],
        ['lifecycle', source(counts(5))],
      ],
      onReadError,
    });

    const { series } = await collect(reader);

    expect(onReadError).toHaveBeenCalledExactlyOnceWith('inbox', failure);
    expect(series.map((point) => point.attributes.queue)).toEqual(Array(4).fill('lifecycle'));
  });

  it('calls getJobCounts on the source, so a class-based queue keeps its this', async () => {
    const { meter, reader } = setup();
    const onReadError = vi.fn();
    registerQueueJobsGauge({
      meter,
      description: 'd',
      sources: () => [['lifecycle', new CountingQueue(3)]],
      onReadError,
    });

    const { series } = await collect(reader);

    expect(onReadError).not.toHaveBeenCalled();
    expect(series.find((point) => point.attributes.state === 'waiting')?.value).toBe(3);
  });

  it('reads the sources on every collection, so a replaced source is picked up and the old one is not read', async () => {
    const { meter, reader } = setup();
    const stale = vi.fn(async () => counts(99));
    const sources = new Map<string, QueueJobsSource>([['lifecycle', { getJobCounts: stale }]]);
    registerQueueJobsGauge({ meter, description: 'd', sources: () => sources, onReadError: vi.fn() });

    await collect(reader);
    sources.set('lifecycle', source(counts(1)));
    sources.set('collection', source(counts(7)));
    const { series } = await collect(reader);

    expect(stale).toHaveBeenCalledTimes(1);
    expect(series.filter((point) => point.attributes.state === 'waiting').map((point) => point.value)).toEqual([1, 7]);
  });

  it('stops reading the sources after unregister', async () => {
    const { meter, reader } = setup();
    const getJobCounts = vi.fn(async () => counts(1));
    const gauge = registerQueueJobsGauge({
      meter,
      description: 'd',
      sources: () => [['lifecycle', { getJobCounts }]],
      onReadError: vi.fn(),
    });

    expect((await collect(reader)).series).toHaveLength(4);
    gauge.unregister();
    await collect(reader);
    await collect(reader);

    expect(getJobCounts).toHaveBeenCalledTimes(1);
  });

  it('starts every read before any answers, and observes in source order whatever order the answers arrive in', async () => {
    const resolvers = new Map<string, (value: Record<string, number>) => void>();
    const deferred = (queue: string): QueueJobsSource => ({
      getJobCounts: () => new Promise((resolve) => resolvers.set(queue, resolve)),
    });
    const callbacks: ObservableCallback[] = [];
    const meter = {
      createObservableGauge: () => ({
        addCallback: (callback: ObservableCallback) => void callbacks.push(callback),
        removeCallback: vi.fn(),
      }),
    };
    registerQueueJobsGauge({
      meter,
      description: 'd',
      sources: () => [
        ['first', deferred('first')],
        ['second', deferred('second')],
      ],
      onReadError: vi.fn(),
    });
    const observed: Attributes[] = [];

    const collection = callbacks[0]?.({ observe: (_value, attributes = {}) => void observed.push(attributes) });
    await Promise.resolve();
    expect([...resolvers.keys()]).toEqual(['first', 'second']);
    resolvers.get('second')?.(counts(2));
    await Promise.resolve();
    expect(observed).toEqual([]);
    resolvers.get('first')?.(counts(1));
    await collection;

    expect(observed).toEqual(
      ['first', 'second'].flatMap((queue) => QUEUE_JOB_STATES.map((state) => ({ queue, state }))),
    );
  });
});
