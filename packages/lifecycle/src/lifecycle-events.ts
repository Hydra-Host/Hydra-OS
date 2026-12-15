import type {} from '@hydrahost/plugin-sdk';
import type { BillingFrequency, JobType, RequestSource } from '@repo/database';

declare module '@hydrahost/plugin-sdk' {
  interface HydraOsEventMap {
    'lifecycle.dispatched': {
      jobId: string;
      jobType: JobType;
      deviceId: string;
      /** Pre-resolved deployment (deprovision ends it during dispatch — audit must use this id, not a post-dispatch lookup); null when not pre-resolved (reboot/power). */
      deploymentId: string | null;
      organizationId: string | null;
      source: RequestSource;
      performedBy: string;
    };

    'cluster.attached': {
      deploymentId: string;
      clusterId: string;
      organizationId: string | null;
    };

    'cluster.detached': {
      deploymentId: string;
      clusterId: string | null;
      organizationId: string | null;
    };

    /** An east-west fabric apply for a rental verified, so a provision held for it may proceed. */
    'deployment.fabric_applied': {
      deploymentId: string;
      deviceId: string | null;
      zoneId: string;
      organizationId: string | null;
      pkey: string;
      planId: string;
    };

    /** An east-west fabric write (InfiniBand partition apply or release) for a rental failed after enqueue. */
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

    /** Any job type reached COMPLETED; the per-type events below still fire alongside it. */
    'lifecycle.completed': LifecycleOutcome & LifecycleTiming;
    /** Any job type reached FAILED (aborted: false) or ABORTED (aborted: true). */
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

    'deployment.interruption.scheduled': {
      deploymentId: string;
      organizationId: string | null;
      interruptAt: Date;
    };

    'deployment.interruption.completed': {
      deploymentId: string;
      organizationId: string | null;
    };

    'deployment.interruption.queued': {
      incomingOrgId: string;
      deviceId: string;
      deploymentName: string;
      delayMs: number;
      /** Keys the buyer's queued-notification idempotency. */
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
      /** The authorize gate parked the job (an approval), or the network is not ready: an east-west fabric write has yet to verify, or an SDN provider returned `pendingReason`. */
      cause: 'gate' | 'fabric';
      /** Plugin id the host gate bus attested for a gate deferral; null for a network hold. */
      deferredBy: string | null;
    };
  }
}

interface LifecycleOutcome {
  jobId: string;
  jobType: JobType;
  deviceId: string | null;
  deploymentId: string | null;
  organizationId: string | null;
}

interface LifecycleTiming {
  /** Dispatch to terminal; null when the job never dispatched or its record has no dispatch time. */
  durationMs: number | null;
}

/** What ended a failed job: the hub's own dispatch, the bridge, an abort, or a watchdog or stuck-sweep deadline. */
export type LifecycleFailureReason = 'dispatch_failed' | 'bridge_failed' | 'aborted' | 'deadline_exceeded';
