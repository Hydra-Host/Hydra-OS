import { DetailTabs } from '@repo/domain-ui/components/detail-tabs';
import { DeviceStatusBadge } from '@repo/domain-ui/components/device-status-badge';
import {
  DeviceRoleBadge,
  deviceTabs,
  PowerStatusBadge,
  showsInterfaces,
} from '@repo/domain-ui/components/device-views';
import { Badge } from '@repo/ui/components/badge';
import { ButtonLink } from '@repo/ui/components/button-link';
import { HeaderFact } from '@repo/ui/components/header-fact';
import { PageHeader } from '@repo/ui/components/page-header';
import { Skeleton } from '@repo/ui/components/skeleton';
import { TypewriterText } from '@repo/ui/components/typewriter-text';
import { useDocumentTitle } from '@repo/ui/hooks/use-document-title';
import { useQueryClient } from '@tanstack/react-query';
import { Outlet } from '@tanstack/react-router';
import { Hash, Pencil, Trash2 } from 'lucide-react';
import { SetPrimaryIpsDialog } from '~/components/interfaces/set-primary-ips-dialog';
import { TagsEditor } from '~/components/tags-editor';
import { usePermissions } from '~/hooks/use-permissions';
import { tsr } from '~/lib/api';
import { DeviceLocationFacts, PrimaryIpFacts } from './device-chips';
import type { DeviceRoleConfig, RoleDevice } from './device-roles';
import { useDeviceAccess } from './use-device-access';

/** Shown to users who can update the device once its interfaces have loaded. */
function SetPrimaryIpsAction<D extends RoleDevice>({ config, device }: { config: DeviceRoleConfig<D>; device: D }) {
  const queryClient = useQueryClient();
  const { can } = usePermissions();
  const interfaces = tsr.listDeviceInterfaces.useQuery({
    queryKey: ['device-interfaces', device.deviceId],
    queryData: { params: { deviceId: device.deviceId } },
    enabled: !device.deletedAt && showsInterfaces(device, config.passive),
  });
  if (!can('device', 'update') || interfaces.data?.status !== 200) return null;
  return (
    <SetPrimaryIpsDialog
      deviceId={device.deviceId}
      interfaces={interfaces.data.body}
      onSaved={() => void queryClient.invalidateQueries({ queryKey: [config.itemKey, device.deviceId] })}
    />
  );
}

/** Header, tab strip and outlet shared by every per-role device page; tabs with nothing to show are hidden. */
export function DeviceDetailLayout<D extends RoleDevice>({
  config,
  deviceId,
}: {
  config: DeviceRoleConfig<D>;
  deviceId: string;
}) {
  const { item: device, isPending } = config.useItem(deviceId);
  const access = useDeviceAccess();
  useDocumentTitle(device?.name ?? `${config.label} Detail`);

  if (isPending) {
    return (
      <div className="space-y-6">
        <div className="space-y-3">
          <Skeleton className="h-8 w-48" />
          <Skeleton className="h-4 w-96" />
        </div>
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (!device) {
    return <p className="text-text-muted py-8 text-center">{config.label} not found.</p>;
  }

  const tabs = [...deviceTabs(device, { passive: config.passive }), ...(config.extraTabs ?? [])];

  return (
    <div className="space-y-6">
      <PageHeader
        variant="detail"
        title={<TypewriterText text={device.nickname || device.name} />}
        meta={
          <>
            <DeviceStatusBadge status={device.status} />
            {'powerStatus' in device && <PowerStatusBadge status={device.powerStatus} />}
            {device.deletedAt && <Badge variant="outline">Decommissioned</Badge>}
            <DeviceRoleBadge label={config.label} summary={config.roleSummary(device)} />
          </>
        }
        facts={
          <>
            <DeviceLocationFacts device={device} />
            <HeaderFact label="Serial" icon={Hash}>
              {device.serial}
            </HeaderFact>
            <PrimaryIpFacts device={device} webUiUrl={config.webUiUrl?.(device)} />
          </>
        }
        tags={<TagsEditor key={deviceId} objectType="DEVICE" objectId={deviceId} />}
        actions={
          !device.deletedAt && (
            <>
              <SetPrimaryIpsAction config={config} device={device} />
              {access.canEdit && (
                <ButtonLink variant="outline" size="sm" disabled={access.pending} {...config.edit(deviceId)}>
                  <Pencil className="mr-2 h-4 w-4" />
                  Edit
                </ButtonLink>
              )}
              {access.canDecommission && (
                <ButtonLink
                  variant="destructive"
                  size="sm"
                  disabled={access.pending}
                  {...config.decommission(deviceId)}
                >
                  <Trash2 className="mr-2 h-4 w-4" />
                  Decommission
                </ButtonLink>
              )}
            </>
          )
        }
      >
        <DetailTabs basePath={`${config.listPath}/${deviceId}`} tabs={tabs} />
      </PageHeader>
      <Outlet />
    </div>
  );
}
