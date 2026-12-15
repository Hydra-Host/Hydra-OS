import type { DeviceCore } from '@repo/api-client';
import {
  deviceModelHeight,
  deviceModelLabel,
  rackFactTarget,
  rackPlacementLabel,
} from '@repo/domain-ui/components/device-views';
import { rackFaceLabel, rackPositionLabel } from '@repo/domain-ui/components/rack-views';
import { SummaryRow } from '@repo/ui/components/detail-section';
import { FactCard } from '@repo/ui/components/fact-card';
import { HeaderFactExternal } from '@repo/ui/components/header-fact';
import { ChevronRight, ExternalLink, MapPin } from 'lucide-react';
import { Fragment, type ReactNode } from 'react';
import { EmptyCell } from '~/components/empty-cell';
import { EntityChip, EntityFact } from '~/components/entity-chip';
import { SummaryChip } from '~/components/summary-chips';

/** `Nvidia SN2201 · 1U` */
export function DeviceModelChip({ model }: { model: DeviceCore['deviceModel'] }) {
  if (!model) return <EmptyCell />;
  return (
    <EntityChip kind="deviceModel" id={model.id} label={deviceModelLabel(model)} secondary={deviceModelHeight(model)} />
  );
}

/** `Region › Zone › Rack › U36 Front`; a device racked without a position ends in `0U`. */
export function DeviceLocationPath({ device }: { device: Pick<DeviceCore, 'zone' | 'rackAssignment'> }) {
  const { zone, rackAssignment } = device;
  const parts: { key: string; node: ReactNode }[] = [];
  if (zone?.region) parts.push({ key: 'region', node: <SummaryChip kind="region" summary={zone.region} /> });
  if (zone) parts.push({ key: 'zone', node: <SummaryChip kind="zone" summary={zone} /> });
  if (rackAssignment) {
    parts.push({
      key: 'rack',
      node: <EntityChip kind="rack" id={rackAssignment.rack.id} label={rackAssignment.rack.name} />,
    });
    parts.push({
      key: 'position',
      node: <span className="font-mono text-sm">{rackPlacementLabel(rackAssignment)}</span>,
    });
  }
  if (parts.length === 0) return <EmptyCell />;
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {parts.map((part, index) => (
        <Fragment key={part.key}>
          {index > 0 && <ChevronRight className="text-text-muted h-3.5 w-3.5" />}
          {part.node}
        </Fragment>
      ))}
    </span>
  );
}

/** Model, Zone and Rack boxes for a detail header; the Rack box carries the position. */
export function DeviceLocationFacts({
  device,
}: {
  device: Pick<DeviceCore, 'deviceModel' | 'zone' | 'rackAssignment'>;
}) {
  const { deviceModel, zone, rackAssignment } = device;
  return (
    <>
      <EntityFact
        label="Model"
        kind="deviceModel"
        target={
          deviceModel && {
            id: deviceModel.id,
            name: `${deviceModelLabel(deviceModel)} · ${deviceModelHeight(deviceModel)}`,
          }
        }
      />
      <EntityFact label="Zone" kind="zone" target={zone} />
      <EntityFact label="Rack" kind="rack" target={rackFactTarget(rackAssignment)} />
    </>
  );
}

type IpRef = { id: string; address: string } | null;

/** Primary IPv4 and OOB IP boxes, each linking to its IP address; the Primary IPv4 opens `webUiUrl` when set. */
export function PrimaryIpFacts({
  device,
  webUiUrl,
}: {
  device: { primaryIp4: IpRef; oobIp: IpRef };
  webUiUrl?: string | null;
}) {
  const target = (ip: IpRef) => ip && { id: ip.id, name: ip.address };
  return (
    <>
      {webUiUrl && device.primaryIp4 ? (
        <HeaderFactExternal href={webUiUrl} label="Primary IPv4" icon={ExternalLink}>
          {device.primaryIp4.address}
        </HeaderFactExternal>
      ) : (
        <EntityFact label="Primary IPv4" kind="ipAddress" target={target(device.primaryIp4)} />
      )}
      <EntityFact label="OOB IP" kind="ipAddress" target={target(device.oobIp)} />
    </>
  );
}

/** Overview card with Region, Zone, Rack, Position, Face and Supplier rows; an unracked device shows empty rack rows. */
export function DeviceLocationCard({ device }: { device: Pick<DeviceCore, 'zone' | 'rackAssignment' | 'supplier'> }) {
  const { rackAssignment } = device;
  return (
    <FactCard icon={MapPin} title="Location">
      <SummaryRow label="Region">
        <SummaryChip kind="region" summary={device.zone?.region ?? null} />
      </SummaryRow>
      <SummaryRow label="Zone">
        <SummaryChip kind="zone" summary={device.zone} />
      </SummaryRow>
      <SummaryRow label="Rack">
        {rackAssignment && <EntityChip kind="rack" id={rackAssignment.rack.id} label={rackAssignment.rack.name} />}
      </SummaryRow>
      <SummaryRow label="Position">{rackAssignment && rackPositionLabel(rackAssignment.position)}</SummaryRow>
      <SummaryRow label="Face">{rackAssignment && rackFaceLabel(rackAssignment.face)}</SummaryRow>
      <SummaryRow label="Supplier">
        <SummaryChip kind="organization" summary={device.supplier} />
      </SummaryRow>
    </FactCard>
  );
}
