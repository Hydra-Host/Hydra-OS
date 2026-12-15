import { describe, expect, it } from 'vitest';
import { DcimPortDeleteImpactPathParamsSchema, DeleteImpactSchema, ForceDeleteQuerySchema } from '../delete-impact';

const PORT_ID = '11111111-1111-4111-8111-111111111111';

describe('ForceDeleteQuerySchema', () => {
  it.each([
    [{}, undefined],
    [{ force: 'true' }, true],
    [{ force: 'false' }, false],
  ])('parses %j to force %s', (query, force) => {
    expect(ForceDeleteQuerySchema.parse(query).force).toBe(force);
  });

  it('rejects a value that is not a boolean', () => {
    expect(ForceDeleteQuerySchema.safeParse({ force: 'yes' }).success).toBe(false);
  });
});

describe('DcimPortDeleteImpactPathParamsSchema', () => {
  it('accepts every port kind a port delete covers', () => {
    for (const portType of ['interface', 'console-port', 'console-server-port', 'power-port', 'power-outlet']) {
      expect(DcimPortDeleteImpactPathParamsSchema.safeParse({ portType, portId: PORT_ID }).success).toBe(true);
    }
  });

  it('rejects a circuit side, which is deleted with its circuit', () => {
    expect(
      DcimPortDeleteImpactPathParamsSchema.safeParse({ portType: 'circuit-termination', portId: PORT_ID }).success,
    ).toBe(false);
  });
});

describe('DeleteImpactSchema', () => {
  it('rejects a zero count, since only kinds the delete touches are listed', () => {
    expect(
      DeleteImpactSchema.safeParse({
        permission: 'dcim:delete',
        removes: [{ recordType: 'cable', count: 0, permission: 'dcim:delete' }],
        refusal: null,
      }).success,
    ).toBe(false);
  });
});
