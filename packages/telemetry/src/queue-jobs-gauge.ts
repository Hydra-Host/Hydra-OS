import type { Meter, ObservableCallback } from '@opentelemetry/api';

export const QUEUE_JOBS_METRIC = 'brokkr.queue.jobs';

export const QUEUE_JOB_STATES = ['waiting', 'active', 'failed', 'delayed'] as const;

export interface QueueJobsSource {
  getJobCounts(...states: string[]): Promise<Record<string, number>>;
}

export interface QueueJobsGaugeOptions {
  meter: Pick<Meter, 'createObservableGauge'>;
  description: string;
  /** Read on every collection, so a source added or replaced between collections is picked up. */
  sources: () => Iterable<readonly [queue: string, source: QueueJobsSource]>;
  onReadError: (queue: string, error: unknown) => void;
}

export interface QueueJobsGauge {
  unregister(): void;
}

// Each call adds a callback to the same metric on that meter: sources must not overlap across calls,
// or their series are observed twice.
export function registerQueueJobsGauge(options: QueueJobsGaugeOptions): QueueJobsGauge {
  const gauge = options.meter.createObservableGauge(QUEUE_JOBS_METRIC, { description: options.description });
  const callback: ObservableCallback = async (result) => {
    const reads = await Promise.all(
      [...options.sources()].map(async ([queue, source]) => {
        try {
          return { queue, counts: await source.getJobCounts(...QUEUE_JOB_STATES) };
        } catch (error) {
          options.onReadError(queue, error);
          return { queue, counts: null };
        }
      }),
    );
    // Observed after every read settles, in source order, so the series order never depends on Redis latency.
    for (const { queue, counts } of reads) {
      if (counts === null) continue;
      for (const state of QUEUE_JOB_STATES) {
        result.observe(counts[state] ?? 0, { queue, state });
      }
    }
  };
  gauge.addCallback(callback);
  return { unregister: () => gauge.removeCallback(callback) };
}
