import type { OrganizationMembershipRole, TenantType } from '@hydrahost/plugin-sdk';
import type { DeviceDiagnosticsType, ServerPowerStatus } from '@repo/database';

// Deployment context carried by failure events; events use `null` when the device isn't rented out.
type FailureDeployment = {
  id: string;
  customerOrganizationId: string;
  operatingSystemName: string | null;
  deployer: {
    email: string;
    // Optional on User; null when the deployer never set a name.
    firstName: string | null;
    lastName: string | null;
  };
};

// Public plugin contract: renames break subscribers — keep the old event firing until subscribers migrate, or bump the SDK major.
declare module '@hydrahost/plugin-sdk' {
  interface HydraOsEventMap {
    'organization.created': {
      id: string;
      name: string;
      tenantType: TenantType;
    };

    'organization.suspended': {
      id: string;
      zoneIds: string[];
    };

    'organization.unsuspended': {
      id: string;
      zoneIds: string[];
    };

    'member.added': {
      organizationId: string;
      userId: string;
      email: string;
      firstName: string;
      lastName: string;
      role: OrganizationMembershipRole;
    };

    'member.removed': {
      organizationId: string;
      userId: string;
      email: string;
    };

    'zone.created': {
      id: string;
      name: string;
      networkType: string;
    };

    'zone.deactivated': {
      id: string;
    };

    'zone.registration-approved': {
      id: string;
    };

    'zone.alert': {
      zoneId: string;
      zoneName: string;
      lastHeartbeatAt: Date;
      timeSinceHeartbeatSeconds: number;
      deviceCount: number;
      activeRentalsCount: number;
    };

    // Single zone controller outage inside an otherwise-online zone (zone.alert covers whole-zone outages).
    'bridge.alert': {
      deviceId: string;
      instanceId: string;
      zoneId: string;
      zoneName: string;
      lastSeenAt: Date;
      offlineSince: Date;
      timeSinceLastSeenSeconds: number;
      bridgeVersion: string | null;
    };

    // The set of zone controllers in maintenance changed for the zone, as published to the zone controllers.
    'zctrl.maintenance.changed': {
      zoneId: string;
    };

    /** Fired only for Server-role devices; commissioning/qualify hosts (role=null until Acknowledge) and other roles are excluded.
     * `deployment` is the active deployment or null — filter on it for customer-impacting failures only. */
    'device.failed': {
      deviceId: string;
      deviceName: string;
      primaryIp: string | null;
      // Derived from the type of the job whose status write failed the device; 'status_failed' when none is recorded.
      failureClass: 'provision_failed' | 'deprovision_failed' | 'commission_failed' | 'status_failed';
      // The LifecycleJob id behind the failure, or null when it came from a legacy Job or no job at all.
      lifecycleJobId: string | null;
      // The failing job's error, truncated to 300 chars.
      errorSummary: string | null;
      occurredAt: Date;
      deployment: FailureDeployment | null;
    };

    // Device-reported diagnostics that carried a non-empty `errors` array.
    'device.diagnostics.failed': {
      deviceId: string;
      deviceName: string;
      // Stable per-episode id (the diagnostics row id) so distinct reports don't collapse.
      episodeKey: string;
      type: DeviceDiagnosticsType;
      errors: string[];
      // Never null: diagnostics rows are always written against an active deployment.
      deployment: FailureDeployment;
    };

    // Fired after a Server.powerStatus write commits, only when the value changed; null is "unknown".
    'device.power_changed': {
      deviceId: string;
      from: ServerPowerStatus | null;
      to: ServerPowerStatus | null;
      // power_command: a power or reboot job set the transitional status; lifecycle: that job settled or aborted;
      // watchdog: a stale transitional status was cleared; other: a write outside any of these.
      source: 'bridge' | 'phone_home' | 'power_command' | 'lifecycle' | 'watchdog' | 'other';
    };
  }
}

export {};
