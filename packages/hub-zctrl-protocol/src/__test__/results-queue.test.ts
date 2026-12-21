import { describe, expect, it } from 'vitest';

import {
  RESULTS_QUEUE_NAME,
  SHARED_RESULTS_QUEUE_PREFIX,
  ZoneControllerPresenceHashSchema,
  resultsQueueModeOf,
  zoneResultsQueuePrefix,
} from '../index.js';

describe('results queue names', () => {
  it('keeps the queue name and the shared prefix of the wire', () => {
    expect(RESULTS_QUEUE_NAME).toBe('inbox');
    expect(SHARED_RESULTS_QUEUE_PREFIX).toBe('results');
  });

  it('uses the zone id as the zone prefix', () => {
    expect(zoneResultsQueuePrefix('z1')).toBe('z1');
  });

  it('tells the shared prefix from a zone prefix', () => {
    expect(resultsQueueModeOf('results')).toBe('shared');
    expect(resultsQueueModeOf('z1')).toBe('zone');
  });

  it('parses a presence hash with and without the results queue field', () => {
    expect(ZoneControllerPresenceHashSchema.parse({ instance_id: 'i1', results_queue: 'zone' }).results_queue).toBe(
      'zone',
    );
    expect(ZoneControllerPresenceHashSchema.parse({ instance_id: 'i1' }).results_queue).toBeUndefined();
  });
});
