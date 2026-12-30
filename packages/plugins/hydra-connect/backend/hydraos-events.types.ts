import type { OrganizationMembershipRole, TenantType } from '@hydrahost/plugin-sdk';
import type {
  BillingFrequency,
  DeviceDiagnosticsType,
  JobType,
  RequestSource,
  ServerPowerStatus,
} from '@repo/database';

// Copies of core's apps/api/src/events/hydraos-events.types.ts and packages/lifecycle/src/lifecycle-events.ts (augmentations
// don't cross projects). usage-events.spec.ts checks the names, apps/api's hydra-connect-event-mirror.spec.ts the payloads.

type FailureDeployment = {
  id: string;
  customerOrganizationId: string;
  operatingSystemName: string | null;
  deployer: {
    email: string;
    firstName: string | null;
    lastName: string | null;
  };
};

interface LifecycleOutcome {
  jobId: string;
  jobType: JobType;
  deviceId: string | null;
  deploymentId: string | null;
  organizationId: string | null;
}

interface LifecycleTiming {
  durationMs: number | null;
}

type LifecycleFailureReason = 'dispatch_failed' | 'bridge_failed' | 'aborted' | 'deadline_exceeded';

declare module '@hydrahost/plugin-sdk' {
  interface HydraOsEventMap {
    'organization.created': { id: string; name: string; tenantType: TenantType };
    'organization.suspended': { id: string; zoneIds: string[] };
    'organization.unsuspended': { id: string; zoneIds: string[] };
    'member.added': {
      organizationId: string;
      userId: string;
      email: string;
      firstName: string;
      lastName: string;
      role: OrganizationMembershipRole;
    };
    'member.removed': { organizationId: string; userId: string; email: string };
    'zone.created': { id: string; name: string; networkType: string };
    'zone.deactivated': { id: string };
    'zone.alert': {
      zoneId: string;
      zoneName: string;
      lastHeartbeatAt: Date;
      timeSinceHeartbeatSeconds: number;
      deviceCount: number;
      activeRentalsCount: number;
    };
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
    'zctrl.maintenance.changed': { zoneId: string };
    'device.failed': {
      deviceId: string;
      deviceName: string;
      primaryIp: string | null;
      failureClass: 'provision_failed' | 'deprovision_failed' | 'commission_failed' | 'status_failed';
      lifecycleJobId: string | null;
      errorSummary: string | null;
      occurredAt: Date;
      deployment: FailureDeployment | null;
    };
    'device.diagnostics.failed': {
      deviceId: string;
      deviceName: string;
      episodeKey: string;
      type: DeviceDiagnosticsType;
      errors: string[];
      deployment: FailureDeployment;
    };
    'device.power_changed': {
      deviceId: string;
      from: ServerPowerStatus | null;
      to: ServerPowerStatus | null;
      source: 'bridge' | 'phone_home' | 'power_command' | 'lifecycle' | 'watchdog' | 'other';
    };

    'lifecycle.dispatched': {
      jobId: string;
      jobType: JobType;
      deviceId: string;
      deploymentId: string | null;
      organizationId: string | null;
      source: RequestSource;
      performedBy: string;
    };
    'cluster.attached': { deploymentId: string; clusterId: string; organizationId: string | null };
    'cluster.detached': { deploymentId: string; clusterId: string | null; organizationId: string | null };
    'deployment.fabric_applied': {
      deploymentId: string;
      deviceId: string | null;
      zoneId: string;
      organizationId: string | null;
      pkey: string;
      planId: string;
    };
    'deployment.fabric_failed': {
      deploymentId: string;
      deviceId: string | null;
      zoneId: string;
      organizationId: string | null;
      operation: 'apply' | 'release';
      pkey: string | null;
      planId: string;
      errorCode: string;
      message: string;
    };
    'lifecycle.completed': LifecycleOutcome & LifecycleTiming;
    'lifecycle.failed': LifecycleOutcome &
      LifecycleTiming & { aborted: boolean; reason: LifecycleFailureReason; error: string };
    'provision.completed': LifecycleOutcome & LifecycleTiming;
    'provision.failed': LifecycleOutcome & {
      reason: LifecycleFailureReason;
      error: string;
      customerNotified?: boolean;
    };
    'reprovision.completed': LifecycleOutcome;
    'deprovision.completed': LifecycleOutcome;
    'deprovision.failed': LifecycleOutcome & { error: string };
    'deployment.interruption.scheduled': { deploymentId: string; organizationId: string | null; interruptAt: Date };
    'deployment.interruption.completed': { deploymentId: string; organizationId: string | null };
    'deployment.interruption.queued': {
      incomingOrgId: string;
      deviceId: string;
      deploymentName: string;
      delayMs: number;
      incomingJobId: string;
    };
    'provision.started': {
      jobId: string;
      deviceId: string;
      deploymentId: string;
      organizationId: string | null;
      internalProvision: boolean;
      manualBilling: boolean;
      billingFrequency: BillingFrequency;
      reservationPrice: number | null;
      deviceName: string;
      deviceClass: string;
      supplierOrganizationId: string | null;
    };
    'lifecycle.deferred': {
      jobId: string;
      jobType: JobType;
      deviceId: string;
      deploymentId: string | null;
      organizationId: string | null;
      source: RequestSource;
      performedBy: string;
      reason: string;
      cause: 'gate' | 'fabric';
      deferredBy: string | null;
    };
  }
}

export {};
