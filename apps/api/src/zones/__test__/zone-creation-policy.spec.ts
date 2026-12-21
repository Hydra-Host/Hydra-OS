import { ForbiddenException } from '@nestjs/common';
import { TenantType } from '@repo/database';
import { describe, expect, it } from 'vitest';
import { ZoneCreationPolicy } from '../zone-creation-policy';

const policy = (types: TenantType[]) => new ZoneCreationPolicy({ getAllowedOrgTypes: () => types });

describe('ZoneCreationPolicy', () => {
  it('approves each zone when the edition allows only demand organizations', () => {
    expect(
      policy([TenantType.DemandCustomer]).decide({ tenantType: TenantType.DemandCustomer, zonesApprovedAt: null }),
    ).toBe('APPROVED');
  });

  it('refuses a demand organization when the edition allows supply organizations', () => {
    expect(() =>
      policy([TenantType.DemandCustomer, TenantType.SupplyCustomer]).decide({
        tenantType: TenantType.DemandCustomer,
        zonesApprovedAt: null,
      }),
    ).toThrow(ForbiddenException);
  });

  it('holds the zone of an unapproved supply organization', () => {
    expect(
      policy([TenantType.DemandCustomer, TenantType.SupplyCustomer]).decide({
        tenantType: TenantType.SupplyCustomer,
        zonesApprovedAt: null,
      }),
    ).toBe('PENDING');
  });

  it('approves the zone of an approved supply organization', () => {
    expect(
      policy([TenantType.DemandCustomer, TenantType.SupplyCustomer]).decide({
        tenantType: TenantType.SupplyCustomer,
        zonesApprovedAt: new Date(),
      }),
    ).toBe('APPROVED');
  });
});
