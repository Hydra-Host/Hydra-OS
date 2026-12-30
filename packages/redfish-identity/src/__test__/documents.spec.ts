import { describe, expect, it } from 'vitest';

import { computerSystemSchema, managerSchema, serviceRootSchema } from '../documents';

describe('identity documents', () => {
  it('reads the fields the identity probe consumes', () => {
    expect(serviceRootSchema.parse({ Vendor: 'Dell', Systems: { '@odata.id': '/redfish/v1/Systems' } })).toMatchObject({
      Vendor: 'Dell',
      Systems: { '@odata.id': '/redfish/v1/Systems' },
    });
    expect(
      computerSystemSchema.parse({
        Model: 'PowerEdge XE9680',
        SKU: 'tag',
        ProcessorSummary: { Model: 'Intel(R) Xeon(R) Platinum 8480+' },
        Links: { ManagedBy: [{ '@odata.id': '/redfish/v1/Managers/iDRAC.Embedded.1' }] },
      }).Links?.ManagedBy?.[0]?.['@odata.id'],
    ).toBe('/redfish/v1/Managers/iDRAC.Embedded.1');
    expect(managerSchema.parse({ Model: '16G Monolithic', FirmwareVersion: 7 })).toMatchObject({
      Model: '16G Monolithic',
      FirmwareVersion: null,
    });
  });
});
