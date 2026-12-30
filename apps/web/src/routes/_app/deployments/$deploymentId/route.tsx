import { createFileRoute, Outlet, redirect } from '@tanstack/react-router';
import { Ambulance, CalendarCheck, MapPin, Power, RefreshCw, Settings } from 'lucide-react';

import { type Deployment, deploymentProvisionFact } from '@repo/api-client';
import { DetailTabs } from '@repo/domain-ui/components/detail-tabs';
import { DeviceStatusBadge } from '@repo/domain-ui/components/device-status-badge';
import { MaintenanceBadge } from '@repo/domain-ui/components/maintenance-badge';
import { DEPLOYMENT_TABS } from '@repo/domain-ui/hooks/catalog-tabs';
import { Alert, AlertDescription, AlertTitle } from '@repo/ui/components/alert';
import { ButtonLink } from '@repo/ui/components/button-link';
import { CountdownTimer } from '@repo/ui/components/countdown-timer';
import { HeaderFact } from '@repo/ui/components/header-fact';
import { PageHeader } from '@repo/ui/components/page-header';
import { TypewriterText } from '@repo/ui/components/typewriter-text';
import { isRescueEligibleStatus } from '@repo/utils';

import { useActiveOrganizationId } from '~/hooks/use-active-organization-id';
import { useDeploymentEvents } from '~/hooks/use-device-events';
import { usePermissions } from '~/hooks/use-permissions';
import { tsr } from '~/lib/api';
import { formatProvisionInstant, isDeploymentLifecycleInProgress } from '~/lib/deployment-provision';
import { isLocalSimulationEnabled } from '~/lib/env';
import { deploymentQueryKey } from '~/lib/query-keys';
import { PluginSlot } from '~/plugin-host/plugin-slot';

export const Route = createFileRoute('/_app/deployments/$deploymentId')({
  staticData: {
    breadcrumb: (data) => (data as Deployment)?.customer?.deviceName ?? 'Deployment',
  },
  loader: async ({ context: { queryClient }, params }) => {
    const response = await queryClient.fetchQuery({
      queryKey: deploymentQueryKey(params.deploymentId),
      queryFn: () =>
        tsr.getDeploymentById.query({
          params: { id: params.deploymentId },
        }),
    });

    if (response.status === 404) {
      queryClient.removeQueries({ queryKey: deploymentQueryKey(params.deploymentId), exact: true });
      throw redirect({
        to: '/deployments',
        search: { unavailable: 'ended' },
      });
    }
    if (response.status !== 200) {
      throw new Error('Failed to load deployment');
    }

    return response.body;
  },
  component: DeploymentLayout,
  notFoundComponent: DeploymentNotFound,
});

function DeploymentNotFound() {
  return <p className="text-text-muted py-8 text-center">Deployment not found.</p>;
}

function DeploymentLayout() {
  const deployment = Route.useLoaderData();
  useDeploymentEvents(String(deployment.id));

  return (
    <div className="space-y-6">
      <DeploymentHeader deployment={deployment} />
      <Outlet />
    </div>
  );
}

function DeploymentHeader({ deployment }: { deployment: Deployment }) {
  const activeOrgId = useActiveOrganizationId();
  const { can, isLoading: permissionsLoading } = usePermissions();
  const canUpdate = can('deployment', 'update');
  const canPowerControl = can('device', 'power-control');
  // An action is hidden only once permissions are known to exclude it; during the load it renders disabled,
  // so the header does not flash its buttons in and out.
  const showsUpdateActions = permissionsLoading || canUpdate;
  const showsPowerControl = permissionsLoading || canPowerControl;
  const isQueued = deployment.status?.label?.toLowerCase() === 'queued';
  const provisioned = deploymentProvisionFact(deployment);
  const inRescueMode = !!deployment.specs?.current_rescue_operating_system_name;
  // Entering rescue needs a settled status; Exit must not wait for one, or a device in rescue strands. Neither may run mid-lifecycle; the permission gate covers both.
  const canEnterRescueMode = isRescueEligibleStatus(deployment.status?.value);
  const isLifecycleInProgress = isDeploymentLifecycleInProgress(deployment.status?.value);

  return (
    <>
      <PageHeader
        variant="detail"
        title={<TypewriterText text={deployment.customer?.deviceName || 'Deployment'} />}
        meta={
          <>
            <DeviceStatusBadge status={deployment.status?.label ?? ''} />
            <MaintenanceBadge audience="tenant" variant="label" window={deployment.maintenance} />
            <DeviceStatusBadge status={deployment.powerStatus?.label || ''} icon={Power} />
          </>
        }
        facts={
          <>
            <HeaderFact label="Location" icon={MapPin}>
              {deployment.location}
            </HeaderFact>
            <HeaderFact label={provisioned.label} icon={CalendarCheck}>
              {provisioned.at && formatProvisionInstant(provisioned.at)}
            </HeaderFact>
          </>
        }
        actions={
          <>
            {showsUpdateActions && (
              <ButtonLink
                variant="outline"
                size="sm"
                to="/deployments/$deploymentId/reprovision"
                params={{ deploymentId: String(deployment.id) }}
                disabled={permissionsLoading || ((isQueued || deployment.isLocked) && !isLocalSimulationEnabled())}
              >
                <RefreshCw className="mr-2 h-4 w-4" />
                Reprovision
              </ButtonLink>
            )}
            {showsPowerControl && (
              <ButtonLink
                variant="outline"
                size="sm"
                to="/deployments/$deploymentId/power-control"
                params={{ deploymentId: String(deployment.id) }}
                disabled={permissionsLoading}
              >
                <Power className="mr-2 h-4 w-4" />
                Power Control
              </ButtonLink>
            )}
            {showsUpdateActions && (
              <ButtonLink
                variant="outline"
                size="sm"
                to="/deployments/$deploymentId/settings"
                params={{ deploymentId: String(deployment.id) }}
                disabled={permissionsLoading}
              >
                <Settings className="mr-2 h-4 w-4" />
                Settings
              </ButtonLink>
            )}
            {inRescueMode
              ? showsUpdateActions && (
                  <ButtonLink
                    variant="destructive"
                    size="sm"
                    to="/deployments/$deploymentId/exit-rescue-mode"
                    params={{ deploymentId: String(deployment.id) }}
                    disabled={permissionsLoading || isLifecycleInProgress}
                  >
                    <Ambulance className="mr-2 h-4 w-4" />
                    Exit Rescue Mode
                  </ButtonLink>
                )
              : showsUpdateActions &&
                canEnterRescueMode && (
                  <ButtonLink
                    variant="outline"
                    size="sm"
                    to="/deployments/$deploymentId/enter-rescue-mode"
                    params={{ deploymentId: String(deployment.id) }}
                    disabled={permissionsLoading || isLifecycleInProgress}
                  >
                    <Ambulance className="mr-2 h-4 w-4" />
                    Rescue Mode
                  </ButtonLink>
                )}
            {activeOrgId && (
              <PluginSlot
                name="deployment-header-actions"
                deploymentId={String(deployment.id)}
                organizationId={activeOrgId}
                deviceName={deployment.customer?.deviceName ?? ''}
                status={deployment.status?.value ?? null}
              />
            )}
          </>
        }
      >
        <DetailTabs basePath={`/deployments/${deployment.id}`} tabs={DEPLOYMENT_TABS} />
      </PageHeader>
      {deployment.scheduledInterruptionTime && (
        <CountdownTimer
          endTime={new Date(deployment.scheduledInterruptionTime)}
          title="This deployment is being interrupted"
          subtext="This deployment will be deprovisioned and reassigned. Please back up any data before the deadline."
        />
      )}
      {deployment.isLocked && (
        <Alert variant="destructive">
          <AlertTitle>Deployment Locked</AlertTitle>
          <AlertDescription>
            This deployment is locked. To perform actions on the deployment, unlock it in the settings page.
          </AlertDescription>
        </Alert>
      )}
    </>
  );
}
