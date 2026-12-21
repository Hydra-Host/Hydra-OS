// Pins buildDiscoveryCompletePayload's job_id: a missing or null job id becomes 'discovery', matching the hub's
// discoveryCompleteDataSchema (z.string().default('discovery')), which rejects null.
import { describe, expect, it } from 'vitest';

import { buildDiscoveryCompletePayload } from '../results.payloads.js';

const BASE = {
  device_id: '8d1f4b2a-6c3e-4f5a-b7d9-0e2c4a6b8d10',
  zone_prefix: '3f2a9c1e-7b4d-4e8a-9c2f-1d6e5b4a3c21',
  fields: ['lshw'],
  timestamp: 1767225600.123,
};

describe('buildDiscoveryCompletePayload job_id', () => {
  it('keeps a given job id', () => {
    expect(buildDiscoveryCompletePayload({ ...BASE, job_id: 'job-1' }).job_id).toBe('job-1');
  });

  it('uses discovery when the job id is absent', () => {
    expect(buildDiscoveryCompletePayload(BASE).job_id).toBe('discovery');
  });

  it('uses discovery when the job id is null', () => {
    expect(buildDiscoveryCompletePayload({ ...BASE, job_id: null }).job_id).toBe('discovery');
  });

  it('serialises the null case to the same bytes as the absent case', () => {
    expect(JSON.stringify(buildDiscoveryCompletePayload({ ...BASE, job_id: null }))).toBe(
      JSON.stringify(buildDiscoveryCompletePayload(BASE)),
    );
  });
});
