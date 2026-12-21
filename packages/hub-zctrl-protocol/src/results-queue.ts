export const RESULTS_QUEUE_NAME = 'inbox';

export const SHARED_RESULTS_QUEUE_PREFIX = 'results';

export const zoneResultsQueuePrefix = (zoneId: string): string => zoneId;

export type ResultsQueueMode = 'zone' | 'shared';

export const resultsQueueModeOf = (prefix: string): ResultsQueueMode =>
  prefix === SHARED_RESULTS_QUEUE_PREFIX ? 'shared' : 'zone';
