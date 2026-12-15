import {
  CustomerDiagnosticLogsIndicator,
  openDiagnosticLogs,
} from '@repo/domain-ui/components/diagnostic-logs-indicator';
import { DeviceDiagnosticsCard } from '~/components/device-diagnostics-card';
import { tsr } from '~/lib/api';
import { deploymentQueryKey } from '~/lib/query-keys';

function useActiveDeployment(deploymentId: string) {
  const query = tsr.getDeploymentById.useQuery({
    queryKey: deploymentQueryKey(deploymentId),
    queryData: { params: { id: deploymentId } },
  });
  return query.data?.status === 200 ? query.data.body : null;
}

export function ActiveDeploymentDiagnostics({ deploymentId }: { deploymentId: string }) {
  const deployment = useActiveDeployment(deploymentId);
  if (deployment === null || !deployment.deviceDiagnostics || deployment.deviceDiagnostics.length === 0) return null;
  return <DeviceDiagnosticsCard diagnostics={deployment.deviceDiagnostics} />;
}

export function ActiveDeploymentDiagnosticsIndicator({ deploymentId }: { deploymentId: string }) {
  const deployment = useActiveDeployment(deploymentId);
  const logs = deployment ? openDiagnosticLogs(deployment.deviceDiagnostics) : null;
  return logs ? <CustomerDiagnosticLogsIndicator logs={logs} /> : null;
}
