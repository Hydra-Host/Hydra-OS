import { describe, expect, it } from 'vitest';

import * as service from '../../../agent/result-publisher/result-publisher.service';
import { RESULT_PUBSUB_TIMEOUT } from '../result-pubsub.port';

describe('result-pubsub port', () => {
  it('re-exports the same RESULT_PUBSUB_TIMEOUT symbol from the result publisher service', () => {
    expect(service.RESULT_PUBSUB_TIMEOUT).toBe(RESULT_PUBSUB_TIMEOUT);
    expect(RESULT_PUBSUB_TIMEOUT.description).toBe('result-pubsub-timeout');
  });
});
