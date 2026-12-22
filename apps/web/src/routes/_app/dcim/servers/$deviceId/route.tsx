import { createFileRoute, Link, Outlet, useLocation } from '@tanstack/react-router';
import { Hash, Power, ScanSearch } from 'lucide-react';
import { useState } from 'react';

import { PowerServerRequestSchema, type PowerServerRequest, type Server } from '@repo/api-client';
import { DeviceStatusBadge } from '@repo/domain-ui/components/device-status-badge';
import { withSharedDeviceTabs } from '@repo/domain-ui/components/device-views';
import { BmcHeaderFact, HealthHeaderFact } from '@repo/domain-ui/components/diagnostic-header-facts';
import { ResponsiveNavTabs } from '@repo/domain-ui/components/responsive-nav-tabs';
import { tabHref, visibleTabs } from '@repo/domain-ui/hooks/server-tabs';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@repo/ui/components/alert-dialog';
import { Button } from '@repo/ui/components/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@repo/ui/components/dropdown-menu';
import { HeaderFact } from '@repo/ui/components/header-fact';
import { PageHeader } from '@repo/ui/components/page-header';
import { Skeleton } from '@repo/ui/components/skeleton';
import { TypewriterText } from '@repo/ui/components/typewriter-text';
import { isPowerActionDisabled, type PowerAction } from '@repo/utils';
import { ActiveDeploymentDiagnosticsIndicator } from '~/components/active-deployment-diagnostics';
import { DeviceLocationFacts } from '~/components/devices/device-chips';
import { serverQueryKey } from '~/components/devices/device-tab-sources';
import { useCanViewJobHistory } from '~/components/job-history-table';
import { RecentJobChip, type RecentJob } from '~/components/recent-job-chip';
import { TagsEditor } from '~/components/tags-editor';
import { useCanAccessDeviceSecrets } from '~/hooks/use-can-access-device-secrets';
import { useDcimDeviceEvents } from '~/hooks/use-device-events';
import { usePermissions } from '~/hooks/use-permissions';
import { tsr } from '~/lib/api';
import { HubDiagnosticsProvider } from '~/lib/diagnostics-api';
import { isPluginDetailPath, resolveActiveDetailTab } from '~/plugin-host/entity-detail-tabs';
import { usePluginDetailTabs } from '~/plugin-host/use-plugin-detail-tabs';
import { showsPowerMenu, toDiagnosticDevice } from './-header-lines';
import { GATE_PASSES, SERVER_TABS } from './-server-tabs';

export const Route = createFileRoute('/_app/dcim/servers/$deviceId')({
  staticData: {
    breadcrumb: (data) => {
      const device = data as Server;
      return device?.dcim?.nickname || device?.name || 'Server';
    },
  },
  loader: async ({ context: { queryClient }, params }) => {
    const response = await queryClient.fetchQuery({
      queryKey: serverQueryKey(params.deviceId),
      queryFn: () =>
        tsr.getServerById.query({
          params: { deviceId: params.deviceId },
        }),
    });

    if (response.status !== 200) {
      throw new Error('Failed to load server');
    }

    return response.body;
  },
  component: ServerLayout,
  pendingComponent: ServerLayoutSkeleton,
});

function ServerLayoutSkeleton() {
  return (
    <div className="space-y-6">
      <div className="space-y-3">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-6 w-64" />
        <Skeleton className="h-4 w-32" />
      </div>
      <Skeleton className="h-64 w-full" />
    </div>
  );
}

function ServerLayout() {
  const device = Route.useLoaderData();
  useDcimDeviceEvents(device.id);

  return (
    <HubDiagnosticsProvider>
      <div className="space-y-6">
        <ServerHeader device={device} />
        <Outlet />
      </div>
    </HubDiagnosticsProvider>
  );
}

type ServerPowerAction = PowerServerRequest['action'];

const POWER_ACTIONS: Record<ServerPowerAction, { label: string; guard: PowerAction; description: string }> = {
  on: { label: 'Power on', guard: 'on', description: 'The zone controller powers the server on through its BMC.' },
  off: {
    label: 'Power off',
    guard: 'off',
    description:
      'The zone controller powers the server off through its BMC with a graceful ACPI shutdown and forces the power off only when the host is still on after 90 seconds.',
  },
  cycle: {
    label: 'Power cycle',
    guard: 'power-cycle',
    description:
      'The zone controller restarts the server with a graceful ACPI shutdown and forces the power off only when the host is still on after 90 seconds. The server is then powered back on.',
  },
};

function ServerPowerMenu({
  device,
  disabled,
  onStarted,
}: {
  device: Server;
  disabled: boolean;
  onStarted: (job: RecentJob) => void;
}) {
  const [confirming, setConfirming] = useState<ServerPowerAction | null>(null);
  const { mutate: powerServer, isPending } = tsr.powerServer.useMutation({
    meta: { successMessage: 'Power action started' },
    onSuccess: (response) => {
      if (response.status === 200) onStarted({ jobId: response.body.jobId, label: 'power', startedAt: Date.now() });
      setConfirming(null);
    },
  });
  const pending = confirming ? POWER_ACTIONS[confirming] : null;

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="sm" disabled={disabled || isPending}>
            <Power className="mr-2 h-4 w-4" />
            Power
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {PowerServerRequestSchema.shape.action.options.map((action) => (
            <DropdownMenuItem
              key={action}
              disabled={isPowerActionDisabled(
                { status: device.status, powerStatus: device.powerStatus },
                POWER_ACTIONS[action].guard,
              )}
              onClick={() => setConfirming(action)}
            >
              {POWER_ACTIONS[action].label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <AlertDialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{pending?.label}</AlertDialogTitle>
            <AlertDialogDescription>{pending?.description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isPending}>Cancel</AlertDialogCancel>
            <Button
              disabled={isPending || confirming === null}
              onClick={() => {
                if (confirming) powerServer({ params: { deviceId: device.id }, body: { action: confirming } });
              }}
            >
              {pending?.label}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function ServerHeader({ device }: { device: Server }) {
  const { can, gate } = usePermissions();
  const { canView: canViewJobs } = useCanViewJobHistory();
  const { canAccess: canAccessSecrets } = useCanAccessDeviceSecrets();
  const diagnosticDevice = toDiagnosticDevice(device);
  const displayName = diagnosticDevice.displayName;
  const deviceId = device.id;
  const [recentJob, setRecentJob] = useState<RecentJob | null>(null);
  const { mutate: collectInventory, isPending: isCollecting } = tsr.collectServerInventory.useMutation({
    meta: { successMessage: 'Discovery collection started' },
    onSuccess: (response) => {
      if (response.status === 200)
        setRecentJob({ jobId: response.body.jobId, label: 'collection', startedAt: Date.now() });
    },
  });
  const pathname = useLocation({ select: (location) => location.pathname });
  const basePath = `/dcim/servers/${deviceId}`;
  const hostTabs = withSharedDeviceTabs(
    visibleTabs(
      SERVER_TABS,
      { canAccessJobLogs: can('job-log', 'access'), canViewJobs, canAccessSecrets },
      GATE_PASSES,
    ),
    device,
    'networking',
  );
  const pluginTabs = usePluginDetailTabs('device', deviceId);
  const tabs = [...hostTabs, ...pluginTabs];
  const active =
    resolveActiveDetailTab(pathname, basePath, hostTabs, pluginTabs) ??
    (isPluginDetailPath(pathname, basePath) ? undefined : tabs[0]);
  const power = gate('device', 'power-control');

  return (
    <PageHeader
      variant="detail"
      title={<TypewriterText text={displayName} />}
      meta={
        <>
          {device.status?.label && <DeviceStatusBadge status={device.status.label} />}
          {device.powerStatus?.label && <DeviceStatusBadge status={device.powerStatus.label} icon={Power} />}
          {device.deployment?.id && (
            <Link to="/dcim/servers/$deviceId/diagnostics" params={{ deviceId }}>
              <ActiveDeploymentDiagnosticsIndicator deploymentId={device.deployment.id} />
            </Link>
          )}
        </>
      }
      facts={
        <>
          <DeviceLocationFacts device={device} />
          <HeaderFact label="Serial" icon={Hash}>
            {device.serial}
          </HeaderFact>
          <BmcHeaderFact device={diagnosticDevice} />
          <HealthHeaderFact device={diagnosticDevice} />
        </>
      }
      tags={<TagsEditor key={deviceId} objectType="DEVICE" objectId={deviceId} />}
      actions={
        <div className="flex flex-col items-end gap-2">
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={isCollecting}
              onClick={() => collectInventory({ params: { deviceId }, body: {} })}
            >
              <ScanSearch className="mr-2 h-4 w-4" />
              {isCollecting ? 'Collecting…' : 'Collect'}
            </Button>
            {showsPowerMenu(device) && power.visible && (
              <ServerPowerMenu device={device} disabled={power.disabled} onStarted={setRecentJob} />
            )}
          </div>
          {recentJob && <RecentJobChip deviceId={deviceId} job={recentJob} />}
        </div>
      }
    >
      <ResponsiveNavTabs
        tabs={tabs.map((tab) => ({ name: tab.name, href: tabHref(basePath, tab) }))}
        activeValue={active ? tabHref(basePath, active) : ''}
      />
    </PageHeader>
  );
}
