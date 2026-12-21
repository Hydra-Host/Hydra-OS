import { RESULTS_PREFIX, RESULTS_QUEUE_NAME } from '../constants/queue.constants';

export interface ResultsQueueSource {
  label: string;
  prefix: string;
  queueName: string;
  zoneId: string | null;
}

export const SHARED_RESULTS_SOURCE: ResultsQueueSource = {
  label: `${RESULTS_PREFIX}:${RESULTS_QUEUE_NAME}`,
  prefix: RESULTS_PREFIX,
  queueName: RESULTS_QUEUE_NAME,
  zoneId: null,
};

export function initialResultsQueueSources(): readonly ResultsQueueSource[] {
  return [SHARED_RESULTS_SOURCE];
}
