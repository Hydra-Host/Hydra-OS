import { describe, expect, it } from 'vitest';
import { BmcHandler } from '../bmc.handler';

const lan = { ipv4: '10.0.0.2/24', mac: '02:00:00:00:00:02', ipv6: null };

describe('BmcHandler', () => {
  const handler = new BmcHandler();

  it('writes no firmware row without a firmware revision — BMC identity is written to the IPMI Interface by ipmi-interface.composer', async () => {
    expect(await handler.handle(handler.schema.parse(lan))).toEqual({});
  });

  it('writes no firmware row for a null or blank firmware revision', async () => {
    expect(await handler.handle(handler.schema.parse({ ...lan, firmwareRevision: null }))).toEqual({});
    expect(await handler.handle(handler.schema.parse({ ...lan, firmwareRevision: '  ' }))).toEqual({});
  });

  it('stores the table vendor for a known manufacturer id whatever name ipmitool printed', async () => {
    const input = handler.schema.parse({
      ...lan,
      firmwareRevision: '7.00',
      manufacturerId: 674,
      manufacturerName: 'DELL Inc',
      productId: 256,
    });
    expect(await handler.handle(input)).toEqual({
      upserts: { firmwares: [{ type: 'BMC', vendor: 'Dell Inc.', version: '7.00' }] },
    });
  });

  it('stores the manufacturer name as vendor for an id outside the table', async () => {
    const input = handler.schema.parse({
      ...lan,
      firmwareRevision: '1.10',
      manufacturerId: 99999,
      manufacturerName: ' Example Maker ',
    });
    expect(await handler.handle(input)).toEqual({
      upserts: { firmwares: [{ type: 'BMC', vendor: 'Example Maker', version: '1.10' }] },
    });
  });

  it('derives the vendor from the manufacturer id when ipmitool printed no usable name', async () => {
    for (const manufacturerName of ['Unknown (0x2A2)', 'Unknown', null, '  ']) {
      const input = handler.schema.parse({ ...lan, firmwareRevision: '7.00', manufacturerId: 674, manufacturerName });
      expect(await handler.handle(input)).toEqual({
        upserts: { firmwares: [{ type: 'BMC', vendor: 'Dell Inc.', version: '7.00' }] },
      });
    }
  });

  it('keeps a stable vendor label for a manufacturer id outside the table', async () => {
    const input = handler.schema.parse({
      ...lan,
      firmwareRevision: '1.10',
      manufacturerId: 99999,
      manufacturerName: 'Unknown (0x1869F)',
    });
    expect(await handler.handle(input)).toEqual({
      upserts: { firmwares: [{ type: 'BMC', vendor: 'IANA 99999', version: '1.10' }] },
    });
  });

  it('stores a null vendor when the manufacturer name is absent', async () => {
    const input = handler.schema.parse({ ...lan, firmwareRevision: '3.30' });
    expect(await handler.handle(input)).toEqual({
      upserts: { firmwares: [{ type: 'BMC', vendor: null, version: '3.30' }] },
    });
  });

  it('rejects missing ipv4', () => {
    expect(handler.schema.safeParse({ mac: '02:00:00:00:00:02' }).success).toBe(false);
  });

  it('rejects empty mac', () => {
    expect(handler.schema.safeParse({ ipv4: '10.0.0.2/24', mac: '' }).success).toBe(false);
  });

  it('accepts ipv6=null (common in prod)', () => {
    expect(handler.schema.safeParse({ ipv4: '10.0.0.2/24', mac: '02:00:00:00:00:02', ipv6: null }).success).toBe(true);
  });

  it('accepts a payload from an agent that sends no firmware fields', () => {
    expect(handler.schema.safeParse(lan).success).toBe(true);
  });
});
