import { describe, expect, it } from 'vitest';
import { PORT_DEVICE_JOINS } from '../port-page.query';

describe('PORT_DEVICE_JOINS', () => {
  it('reads the rack through the live assignment only', () => {
    const sql = PORT_DEVICE_JOINS.text;
    expect(sql).toContain('"DeviceRackAssignment" dra ON dra."deviceId" = d."id" AND dra."deletedAt" IS NULL');
    expect(sql).toContain('"Rack" r ON r."id" = dra."rackId" AND r."deletedAt" IS NULL');
  });
});
