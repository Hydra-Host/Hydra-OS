import { describe, expect, it } from 'vitest';

import { operations } from '../operations/index.js';

const LAN = { ipv4: '10.0.0.2/24', mac: '02:00:00:00:00:02', ipv6: null };

describe('collection.bmc contract', () => {
  it('keeps the firmware revision fields, which an undeclared field would silently strip on the way out', () => {
    const parsed = operations['collection.bmc'].output.parse({
      bmc: { ...LAN, firmwareRevision: '7.00', manufacturerId: 674, manufacturerName: 'DELL Inc', productId: 256 },
    });

    expect(parsed.bmc).toMatchObject({
      firmwareRevision: '7.00',
      manufacturerId: 674,
      manufacturerName: 'DELL Inc',
      productId: 256,
    });
  });

  it('accepts null revision fields', () => {
    const parsed = operations['collection.bmc'].output.parse({
      bmc: { ...LAN, firmwareRevision: null, manufacturerId: null, manufacturerName: null, productId: null },
    });

    expect(parsed.bmc.firmwareRevision).toBeNull();
  });

  it('accepts the output of an agent that sends no revision fields', () => {
    expect(operations['collection.bmc'].output.safeParse({ bmc: LAN }).success).toBe(true);
  });
});
