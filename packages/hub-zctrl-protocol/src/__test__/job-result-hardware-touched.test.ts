import { describe, expect, it } from 'vitest';

import { jobResultEnvelopeSchema } from '../job-result.js';

const RESULT = {
  plan_id: 'plan-1',
  step_name: '__plan__',
  status: 'failed',
  device_id: 'device-1',
  zone_prefix: 'zone-1',
  event_type: 'job_failed',
  action_type: 'provision',
  timestamp: 1,
};

describe('job.result error.hardware_touched', () => {
  it('keeps an explicit untouched flag beside the error message', () => {
    expect(
      jobResultEnvelopeSchema.parse({ ...RESULT, error: { message: 'boom', hardware_touched: false } }).error,
    ).toEqual({ message: 'boom', hardware_touched: false });
  });

  it('accepts an error from a zone controller that sends no flag', () => {
    expect(jobResultEnvelopeSchema.parse({ ...RESULT, error: { message: 'boom' } }).error).toEqual({ message: 'boom' });
  });
});
