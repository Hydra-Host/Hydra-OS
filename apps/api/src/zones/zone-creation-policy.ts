import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { TenantType, type ZoneApprovalState } from '@repo/database';
import type { AllowedOrgTypesProvider } from 'src/organizations/allowed-org-types.provider';
import { ALLOWED_ORG_TYPES } from 'src/organizations/organizations.tokens';

export type ZoneCreationDecision = ZoneApprovalState;

export interface ZoneCreationOwner {
  tenantType: TenantType;
  zonesApprovedAt: Date | null;
}

@Injectable()
export class ZoneCreationPolicy {
  constructor(@Inject(ALLOWED_ORG_TYPES) private readonly allowedOrgTypes: AllowedOrgTypesProvider) {}

  decide(owner: ZoneCreationOwner): ZoneCreationDecision {
    const allowed = this.allowedOrgTypes.getAllowedOrgTypes();
    if (!allowed.includes(TenantType.SupplyCustomer)) return 'APPROVED';
    if (owner.tenantType !== TenantType.SupplyCustomer) {
      throw new ForbiddenException('This organization type cannot create zones');
    }
    return owner.zonesApprovedAt ? 'APPROVED' : 'PENDING';
  }
}
