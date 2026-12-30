import { describe, expect, it } from 'vitest';
import { AnalyticsDateRangeQuerySchema, RentalInvoicesPaginatedQuerySchema } from '../supply-analytics';

const schemas = [
  ['AnalyticsDateRangeQuerySchema', AnalyticsDateRangeQuerySchema],
  ['RentalInvoicesPaginatedQuerySchema', RentalInvoicesPaginatedQuerySchema],
] as const;

describe.each(schemas)('%s dates', (_name, schema) => {
  it.each(['2026-03-01', '2024-02-29', '2026-12-31'])('accepts %s', (value) => {
    expect(schema.safeParse({ startDate: value, endDate: value }).success).toBe(true);
  });

  it('accepts absent dates', () => {
    expect(schema.safeParse({}).success).toBe(true);
  });

  it('reads an empty date as absent', () => {
    const result = schema.safeParse({ startDate: '', endDate: '' });
    expect(result.success).toBe(true);
    expect(result.data?.startDate).toBeUndefined();
    expect(result.data?.endDate).toBeUndefined();
  });

  it.each(['yesterday', '2026-02-30', '2026-13-01', '2026-00-10', '2025-02-29', '2026-3-1', '2026-03-01T00:00:00Z'])(
    'rejects %j with a field message',
    (value) => {
      for (const field of ['startDate', 'endDate']) {
        const result = schema.safeParse({ [field]: value });
        expect(result.success).toBe(false);
        expect(result.error?.issues[0]?.path).toEqual([field]);
        expect(result.error?.issues[0]?.message).toBe('Must be a real calendar date in YYYY-MM-DD form');
      }
    },
  );
});
