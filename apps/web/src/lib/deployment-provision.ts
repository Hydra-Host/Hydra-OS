import { formatShortDateTime } from '@repo/utils';

export const ACTIVE_LIFECYCLE_STATUSES = ['provisioning', 'deprovisioning'] as const;

export type ActiveLifecycleStatus = (typeof ACTIVE_LIFECYCLE_STATUSES)[number];

export function isActiveLifecycleStatus(value: string): value is ActiveLifecycleStatus {
  return (ACTIVE_LIFECYCLE_STATUSES as readonly string[]).includes(value);
}

export function isDeploymentLifecycleInProgress(status: string | undefined | null): boolean {
  return isActiveLifecycleStatus(status ?? '');
}

export const ACTIVE_LIFECYCLE_COPY: Record<ActiveLifecycleStatus, { title: string; description: string }> = {
  provisioning: {
    title: 'Provisioning in progress',
    description: 'Live steps the zone controller is running to provision this deployment.',
  },
  deprovisioning: {
    title: 'Deprovisioning in progress',
    description: 'Live steps the zone controller is running to deprovision this deployment.',
  },
};

export function activeLifecycleCopyForStatus(status: string | undefined | null) {
  if (!status || !isActiveLifecycleStatus(status)) return undefined;
  return ACTIVE_LIFECYCLE_COPY[status];
}

export function formatProvisionInstant(at: string): string {
  return formatShortDateTime(at);
}

/** Full timestamp with its time zone, for a hover title next to the short form. */
export function formatProvisionTitle(at: string): string {
  return new Date(at).toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
  });
}
