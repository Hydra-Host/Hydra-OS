import { useIsInstanceOperator } from '~/hooks/use-is-instance-operator';
import { usePermissions } from '~/hooks/use-permissions';
import { useViewerAudienceFacts } from '~/hooks/use-viewer-audience-facts';

/** Mirrors the hub's device event stream gate: `device:read`, operator-audience `admin.servers:read`, or the instance operator holding `job:read`. */
export function useCanReadDeviceEvents(): boolean {
  const { isInstanceOperator, isPending } = useIsInstanceOperator();
  const { isOperatorAudience, isPending: isAudiencePending } = useViewerAudienceFacts();
  const { can, isLoading } = usePermissions();
  if (isPending || isAudiencePending || isLoading) return false;
  return (
    can('device', 'read') ||
    (isOperatorAudience && can('admin.servers', 'read')) ||
    (isInstanceOperator && can('job', 'read'))
  );
}
