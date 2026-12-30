import { describe, expect, it } from 'vitest';
import { webhookStatsFields } from '../columns.js';

describe('webhookStatsFields', () => {
  it('labels failed as Active with Failures rather than Failed Deliveries', () => {
    const fields = webhookStatsFields({
      total: 3,
      active: 2,
      failed: 1,
      recentDeliveries: [],
    });

    expect(fields).toEqual([
      { label: 'Total Webhooks', value: '3' },
      { label: 'Active', value: '2' },
      { label: 'Active with Failures', value: '1' },
      { label: 'Recent Deliveries', value: '0' },
    ]);
  });
});
