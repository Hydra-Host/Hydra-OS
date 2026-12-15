import type { PluginAuthType } from './request-context';
import type { TenantType } from './shared-types';

/** @experimental */
export interface InstanceOperatorCandidate {
  isInstanceOperator: boolean;
}

/** Decides whether an organization administers this instance. Core falls back to the stored designation.
 * @experimental */
export interface InstanceOperatorPolicy {
  isInstanceOperator(org: InstanceOperatorCandidate): boolean;
}

/** @experimental */
export interface OrgTypePolicy {
  getAllowedOrgTypes(): TenantType[];
}

/** @experimental */
export interface SupplyTenancyPolicy {
  maxSupplyTenants(): number;
}

/** Decides whether the hub serves the zone Telemetry tab. Core keeps it on; an edition that runs telemetry elsewhere turns it off.
 * @experimental */
export interface ZoneTelemetryPolicy {
  hubTabEnabled(): boolean;
}

/** @experimental */
export interface StaffCandidate {
  userId: string;
  /** organizations where the user is a live member */
  memberOrganizationIds: readonly string[];
  authType: PluginAuthType;
  /** SSO provider that created the session, or null */
  sessionProviderId: string | null;
  /** null for an API key */
  sessionCreatedAt: Date | null;
  /** true when the request host is the staff hostname */
  onStaffHost: boolean;
  /** API keys only: the key has the staff flag */
  staffKey: boolean;
}

/** Decides who is staff of this instance. Core has no staff.
 * @experimental */
export interface StaffPolicy {
  /** the organization whose roles hold operator-scope keys */
  staffOrganizationId(): string | null;
  isStaff(candidate: StaffCandidate): boolean;
}

/** The id of the SSO provider that the hub creates for an organization. `StaffCandidate.sessionProviderId` holds it for a session that the provider created.
 * @experimental */
export function organizationSsoProviderId(organizationId: string): string {
  return `org-${organizationId}`;
}
