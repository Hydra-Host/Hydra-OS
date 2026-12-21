import type { Provider } from '@nestjs/common';
import type { ResultsQueueSource } from '../queue/results-queue-sources';
import { ZctrlResultsConsumer } from '../queue/zctrl-results.consumer';

export const ZONE_RESULT_SINK = Symbol('ZONE_RESULT_SINK');

export interface ZoneResultSink {
  attach(source: ResultsQueueSource): void;
  detach(label: string): Promise<void>;
}

export const zoneResultSinkProvider: Provider = {
  provide: ZONE_RESULT_SINK,
  useFactory: (consumer: Pick<ZctrlResultsConsumer, 'attachSource' | 'detachSource'>): ZoneResultSink => ({
    attach: (source) => consumer.attachSource(source),
    detach: (label) => consumer.detachSource(label),
  }),
  inject: [ZctrlResultsConsumer],
};
