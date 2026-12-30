// the csv bulk upsert route stays internal, on its hub path, with the role-gated auth errors
import { describe, expect, it } from 'vitest';
import { bulkUpsertRoutes } from '../contract/bulk-upsert';
import { contract } from '../contract/index';
import { BulkUpsertErrorSchema, BulkUpsertResponseSchema } from '../schemas/bulk-upsert';
import { ErrorResponseSchema } from '../schemas/responses';

describe('bulk upsert contract', () => {
  it('posts to the hub path under the api prefix', () => {
    expect(contract.bulkUpsertTable.method).toBe('POST');
    expect(contract.bulkUpsertTable.path).toBe('/api/v1/bulk-upsert/:table');
  });

  it('stays out of the public api document', () => {
    expect(bulkUpsertRoutes.bulkUpsertTable.metadata.visibility).toBe('internal');
  });

  it('declares the auth errors with the shared error shape and the rest with the bulk upsert shape', () => {
    const { responses } = bulkUpsertRoutes.bulkUpsertTable;
    expect(responses[401]).toBe(ErrorResponseSchema);
    expect(responses[403]).toBe(ErrorResponseSchema);
    expect(responses[200]).toBe(BulkUpsertResponseSchema);
    expect(responses[400]).toBe(BulkUpsertErrorSchema);
    expect(responses[404]).toBe(BulkUpsertErrorSchema);
    expect(responses[409]).toBe(BulkUpsertErrorSchema);
    expect(responses[422]).toBe(BulkUpsertErrorSchema);
  });
});
