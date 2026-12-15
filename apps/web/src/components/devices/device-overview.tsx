import type { DevicePrimaryIp } from '@repo/api-client';
import { DeviceRoleBadge, PduPowerUtilizationCard } from '@repo/domain-ui/components/device-views';
import { CardDescription, CardHeader, CardTitle } from '@repo/ui/components/card';
import { SummaryRow } from '@repo/ui/components/detail-section';
import { FactCard } from '@repo/ui/components/fact-card';
import { FactGrid } from '@repo/ui/components/fact-grid';
import { Network } from 'lucide-react';
import { EntityChip, entityIcon } from '~/components/entity-chip';
import { AddressChip, SummaryChip } from '~/components/summary-chips';
import { tsr } from '~/lib/api';
import { SessionsTable } from '~/routes/_app/bgp/-sessions-table';
import { DeviceLocationCard, DeviceModelChip } from './device-chips';
import { DeviceIdentityCard } from './device-identity-card';
import type { DeviceRoleConfig, RoleDevice } from './device-roles';

function PrimaryIpRow({
  label,
  ip,
  webUiUrl,
}: {
  label: string;
  ip: DevicePrimaryIp | null;
  webUiUrl?: string | null;
}) {
  return (
    <SummaryRow label={label}>
      {ip && (
        <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1">
          <AddressChip summary={ip} webUiUrl={webUiUrl} />
          <SummaryChip kind="vrf" summary={ip.vrf} empty={null} />
          <SummaryChip kind="zone" summary={ip.zone} empty={null} />
        </span>
      )}
    </SummaryRow>
  );
}

/** Rendered only when the device has sessions, so a switch without BGP keeps a short overview. */
function RelatedBgpSessions({ deviceId }: { deviceId: string }) {
  const { data } = tsr.listBgpSessions.useQuery({
    queryKey: ['bgp-sessions', 'device-count', deviceId],
    queryData: { query: { deviceId, pageSize: 1 } },
  });
  if (data?.status !== 200 || data.body.meta.totalItems === 0) return null;
  return (
    <SessionsTable
      name="device-bgp-sessions"
      filter={{ deviceId }}
      hide="device"
      header={
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Network className="h-5 w-5" />
            BGP sessions
          </CardTitle>
          <CardDescription>Sessions this device takes part in.</CardDescription>
        </CardHeader>
      }
    />
  );
}

function PduPowerUtilization({ deviceId }: { deviceId: string }) {
  const { data, isPending } = tsr.getPduPowerUtilization.useQuery({
    queryKey: ['pdu', deviceId, 'power-utilization'],
    queryData: { params: { deviceId } },
  });
  const body = data?.status === 200 ? data.body : undefined;
  return (
    <PduPowerUtilizationCard
      body={body}
      isPending={isPending}
      renderInlet={(inlet) => <EntityChip kind="powerPort" id={inlet.id} label={inlet.name} />}
    />
  );
}

export function DeviceOverview<D extends RoleDevice>({
  config,
  deviceId,
}: {
  config: DeviceRoleConfig<D>;
  deviceId: string;
}) {
  const { item: device } = config.useItem(deviceId);
  if (!device) return null;

  return (
    <div className="space-y-4">
      <FactGrid>
        <DeviceIdentityCard
          device={device}
          nickname={device.nickname}
          edit={device.deletedAt ? null : config.edit(deviceId)}
        >
          <SummaryRow label="Role">
            <DeviceRoleBadge label={config.label} summary={config.roleSummary(device)} />
          </SummaryRow>
          <SummaryRow label="Model">
            <DeviceModelChip model={device.deviceModel} />
          </SummaryRow>
        </DeviceIdentityCard>
        <DeviceLocationCard device={device} />
        <FactCard icon={Network} title="Addressing">
          <PrimaryIpRow label="Primary IPv4" ip={device.primaryIp4} webUiUrl={config.webUiUrl?.(device)} />
          <PrimaryIpRow label="Primary IPv6" ip={device.primaryIp6} />
          <PrimaryIpRow label="OOB IP" ip={device.oobIp} />
        </FactCard>
        <FactCard icon={entityIcon(config.kind)} title={config.label}>
          {config.facts(device)}
        </FactCard>
      </FactGrid>
      {config.kind === 'pdu' && <PduPowerUtilization deviceId={deviceId} />}
      <RelatedBgpSessions deviceId={deviceId} />
    </div>
  );
}
