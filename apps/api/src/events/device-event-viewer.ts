import { ForbiddenException } from '@nestjs/common';
import type { EventViewer } from './events.types';

export interface DeviceEventViewerContext {
  readonly identity: { readonly organizationId: string } | undefined;
  readonly isOperatorAudience: boolean;
  hasPermission(resource: string, action: string): boolean;
  pushIntent(resource: string, action: string, denied: boolean): unknown;
}

export function resolveDeviceEventViewer(contextService: DeviceEventViewerContext): EventViewer {
  const identity = contextService.identity;
  if (identity === undefined) {
    throw new ForbiddenException('You do not have permission to perform this action');
  }

  const canReadAllDevices = contextService.isOperatorAudience && contextService.hasPermission('admin.servers', 'read');
  const canReadDevices = canReadAllDevices || contextService.hasPermission('device', 'read');
  const canReadJobs = contextService.isOperatorAudience && contextService.hasPermission('job', 'read');

  if (!canReadDevices && !canReadJobs) {
    contextService.pushIntent('device', 'read', true);
    throw new ForbiddenException('You do not have permission to perform this action');
  }

  return {
    organizationId: canReadAllDevices ? null : identity.organizationId,
    canReadJobs,
    canReadDevices,
  };
}
