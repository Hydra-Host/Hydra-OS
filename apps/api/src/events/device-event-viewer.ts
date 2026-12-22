import type { EventViewer } from './events.types';

export interface DeviceEventViewerContext {
  readonly identity: { readonly organizationId: string } | undefined;
  readonly isInstanceOperator: boolean;
  readonly isOperatorAudience: boolean;
  hasPermission(resource: string, action: string): boolean;
}

export function resolveDeviceEventViewer(contextService: DeviceEventViewerContext): EventViewer {
  const identity = contextService.identity;
  if (identity === undefined) {
    return { organizationId: null, canReadJobs: false };
  }

  const canReadAllDevices = contextService.isOperatorAudience && contextService.hasPermission('admin.servers', 'read');
  const canReadJobs = contextService.isInstanceOperator && contextService.hasPermission('job', 'read');

  return {
    organizationId: canReadAllDevices ? null : identity.organizationId,
    canReadJobs,
  };
}
