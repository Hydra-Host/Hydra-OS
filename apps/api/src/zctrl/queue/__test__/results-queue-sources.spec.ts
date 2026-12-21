import { describe, expect, it } from 'vitest';
import { RESULTS_PREFIX, RESULTS_QUEUE_NAME } from '../../constants/queue.constants';
import { initialResultsQueueSources, SHARED_RESULTS_SOURCE } from '../results-queue-sources';

describe('results queue sources', () => {
  it('describes the shared inbox with the label the queue.jobs gauge already uses', () => {
    expect(SHARED_RESULTS_SOURCE).toEqual({
      label: `${RESULTS_PREFIX}:${RESULTS_QUEUE_NAME}`,
      prefix: RESULTS_PREFIX,
      queueName: RESULTS_QUEUE_NAME,
      zoneId: null,
    });
  });

  it('starts with the shared inbox as the only source', () => {
    expect(initialResultsQueueSources()).toEqual([SHARED_RESULTS_SOURCE]);
  });
});
