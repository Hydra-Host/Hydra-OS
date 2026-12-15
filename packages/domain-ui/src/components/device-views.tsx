import {
  AirflowSchema,
  SWITCH_FABRICS,
  SWITCH_ROLES,
  type Airflow,
  type DeviceCore,
  type DeviceCoreModelSchema,
  type DeviceRackAssignmentSummarySchema,
  type PduInletUtilization,
  type PduPowerUtilizationResponse,
} from '@repo/api-client';
import { Badge } from '@repo/ui/components/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@repo/ui/components/card';
import { DataTable } from '@repo/ui/components/data-table';
import { SummaryRow } from '@repo/ui/components/detail-section';
import { UtilizationBar } from '@repo/ui/components/utilization-bar';
import { capitalizeFirstLetter } from '@repo/utils';
import type { ColumnDef } from '@tanstack/react-table';
import { Zap } from 'lucide-react';
import type { ReactNode } from 'react';
import type { z } from 'zod';
import { visibleTabs, type ServerTab } from '../hooks/server-tabs';
import { FeedSideBadge, wattsLabel } from './power';
import { rackFaceLabel, rackPositionLabel } from './rack-views';

type RackPlacement = z.infer<typeof DeviceRackAssignmentSummarySchema>;
type DeviceModel = z.infer<typeof DeviceCoreModelSchema>;

const titleCase = (value: string) => value.split('-').map(capitalizeFirstLetter).join('-');

export const SWITCH_ROLE_OPTIONS = SWITCH_ROLES.map((value) => ({ value, label: titleCase(value) }));
export const SWITCH_FABRIC_OPTIONS = SWITCH_FABRICS.map((value) => ({ value, label: titleCase(value) }));

// A total Record, so a new Airflow member fails to compile until it is labeled.
const AIRFLOW_LABELS: Record<Airflow, string> = {
  FrontToRear: 'Front to rear',
  RearToFront: 'Rear to front',
  LeftToRight: 'Left to right',
  RightToLeft: 'Right to left',
  SideToRear: 'Side to rear',
  Passive: 'Passive',
  Mixed: 'Mixed',
};
export const AIRFLOW_OPTIONS = AirflowSchema.options.map((value) => ({ value, label: AIRFLOW_LABELS[value] }));

export function airflowLabel(value: Airflow | null | undefined): string | null {
  return value ? AIRFLOW_LABELS[value] : null;
}

/** `U36 Front`, or `0U` for a device racked without a position. */
export function rackPlacementLabel(placement: Pick<RackPlacement, 'position' | 'face'>): string {
  return placement.position === null
    ? rackPositionLabel(null)
    : `${rackPositionLabel(placement.position)} ${rackFaceLabel(placement.face)}`;
}

/** Header fact target for a rack placement: `R12 · U36 Front`. */
export function rackFactTarget(
  assignment: (Pick<RackPlacement, 'position' | 'face'> & { rack: { id: string; name: string } }) | null,
): { id: string; name: string } | null {
  return assignment && { id: assignment.rack.id, name: `${assignment.rack.name} · ${rackPlacementLabel(assignment)}` };
}

export function deviceModelLabel(model: Pick<DeviceModel, 'manufacturer' | 'model'>): string {
  return `${model.manufacturer.name} ${model.model}`;
}

export function deviceModelHeight(model: Pick<DeviceModel, 'heightU'>): string {
  return `${model.heightU ?? 0}U`;
}

/** `leaf · east-west`: the role detail a switch row and header show next to the role. */
export function switchRoleSummary(device: { switchRole: string | null; fabric: string | null }): string | null {
  return [device.switchRole, device.fabric].filter(Boolean).join(' · ') || null;
}

export function PowerStatusBadge({ status }: { status: string | null }) {
  if (!status) return null;
  return <Badge variant={status === 'On' ? 'online' : 'secondary'}>Power {status.toLowerCase()}</Badge>;
}

const powerStatusRow = (status: string | null) => (
  <SummaryRow label="Power status">{status && <PowerStatusBadge status={status} />}</SummaryRow>
);

const unit = (value: number | null, suffix: string) => (value === null ? null : `${value} ${suffix}`);

export function SwitchFacts(device: {
  switchRole: string | null;
  fabric: string | null;
  portCount: number | null;
  powerStatus: string | null;
}) {
  return (
    <>
      <SummaryRow label="Fabric">{device.fabric}</SummaryRow>
      <SummaryRow label="Switch role">{device.switchRole}</SummaryRow>
      <SummaryRow label="Port count">{device.portCount}</SummaryRow>
      {powerStatusRow(device.powerStatus)}
    </>
  );
}

export function RouterFacts(device: { routerType: string | null; bgpAsn: number | null; powerStatus: string | null }) {
  return (
    <>
      <SummaryRow label="Router type">{device.routerType}</SummaryRow>
      <SummaryRow label="BGP ASN">{device.bgpAsn === null ? null : `AS${device.bgpAsn}`}</SummaryRow>
      {powerStatusRow(device.powerStatus)}
    </>
  );
}

export function PduFacts(device: {
  outletCount: number | null;
  ratedAmperage: number | null;
  voltageType: string | null;
  powerStatus: string | null;
  switchable: boolean | null;
}) {
  return (
    <>
      <SummaryRow label="Outlets">{device.outletCount}</SummaryRow>
      <SummaryRow label="Rated amperage">{unit(device.ratedAmperage, 'A')}</SummaryRow>
      <SummaryRow label="Voltage">{device.voltageType}</SummaryRow>
      <SummaryRow label="Switchable">{device.switchable === null ? null : device.switchable ? 'Yes' : 'No'}</SummaryRow>
      {powerStatusRow(device.powerStatus)}
    </>
  );
}

export function CduFacts(device: {
  coolantType: string | null;
  ratedFlowRateLpm: number | null;
  ratedThermalCapacityKw: number | null;
  airflow: string;
  powerStatus: string | null;
}) {
  return (
    <>
      <SummaryRow label="Coolant">{device.coolantType}</SummaryRow>
      <SummaryRow label="Rated flow">{unit(device.ratedFlowRateLpm, 'L/min')}</SummaryRow>
      <SummaryRow label="Rated thermal capacity">{unit(device.ratedThermalCapacityKw, 'kW')}</SummaryRow>
      <SummaryRow label="Airflow">{device.airflow}</SummaryRow>
      {powerStatusRow(device.powerStatus)}
    </>
  );
}

const heightLabel = (value: number | null) => (value === null ? null : `${value}U`);

/** `fiber · 24 ports`: the role detail a patch panel row and header show next to the role. */
export function patchPanelSummary(device: { panelType: string | null; portCount: number | null }): string | null {
  return (
    [device.panelType, device.portCount === null ? null : `${device.portCount} ports`].filter(Boolean).join(' · ') ||
    null
  );
}

export function PatchPanelFacts(device: {
  panelType: string | null;
  portCount: number | null;
  rackUnitHeight: number | null;
}) {
  return (
    <>
      <SummaryRow label="Panel type">{device.panelType}</SummaryRow>
      <SummaryRow label="Port count">{device.portCount}</SummaryRow>
      <SummaryRow label="Height">{heightLabel(device.rackUnitHeight)}</SummaryRow>
    </>
  );
}

export function RackBrushFacts(device: { brushMaterial: string | null; rackUnitHeight: number | null }) {
  return (
    <>
      <SummaryRow label="Brush material">{device.brushMaterial}</SummaryRow>
      <SummaryRow label="Height">{heightLabel(device.rackUnitHeight)}</SummaryRow>
    </>
  );
}

/** Per-inlet load of a PDU: draw allocated on the cabled power ports against the inlet maximum. */
export function PduPowerUtilizationTable({
  rows,
  isPending,
  renderInlet,
}: {
  rows: PduInletUtilization[];
  isPending: boolean;
  renderInlet: (inlet: PduInletUtilization['powerPort']) => ReactNode;
}) {
  const columns: ColumnDef<PduInletUtilization>[] = [
    { id: 'inlet', header: 'Inlet', cell: ({ row }) => renderInlet(row.original.powerPort) },
    {
      id: 'feedSide',
      header: 'Feed',
      cell: ({ row }) => (row.original.feedSide ? <FeedSideBadge side={row.original.feedSide} /> : '—'),
    },
    { id: 'outletsFed', header: 'Outlets fed', cell: ({ row }) => row.original.outletsFed },
    { id: 'allocated', header: 'Allocated', cell: ({ row }) => wattsLabel(row.original.allocatedW) },
    { id: 'available', header: 'Available', cell: ({ row }) => wattsLabel(row.original.availableW) ?? '—' },
    {
      id: 'utilization',
      header: 'Utilization',
      cell: ({ row }) => (
        <UtilizationBar
          percent={row.original.utilizationPct}
          label={row.original.utilizationPct === null ? undefined : `${row.original.utilizationPct}%`}
        />
      ),
    },
  ];
  return (
    <DataTable
      columns={columns}
      data={rows}
      enablePagination={false}
      emptyMessage={isPending ? 'Loading…' : 'This PDU has no inlet power ports.'}
    />
  );
}

/** Card around `PduPowerUtilizationTable`; each app passes the body from its own query. */
export function PduPowerUtilizationCard({
  body,
  isPending,
  renderInlet,
}: {
  body: PduPowerUtilizationResponse | undefined;
  isPending: boolean;
  renderInlet: (inlet: PduInletUtilization['powerPort']) => ReactNode;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Zap className="h-5 w-5" />
          Power utilization
        </CardTitle>
        <CardDescription>
          Draw allocated on the power ports cabled to this PDU&apos;s outlets, per inlet.
          {body &&
            body.unattributedOutlets > 0 &&
            ` ${body.unattributedOutlets} outlets are not counted because no inlet is recorded as feeding them.`}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <PduPowerUtilizationTable rows={body?.data ?? []} isPending={isPending} renderInlet={renderInlet} />
      </CardContent>
    </Card>
  );
}

/** `Switch · leaf · east-west` */
export function DeviceRoleBadge({ label, summary }: { label: string; summary: string | null }) {
  return <Badge variant="secondary">{summary ? `${label} · ${summary}` : label}</Badge>;
}

type DeviceTabGate = 'interfaces' | 'console' | 'power' | 'frontRear' | 'cables' | 'rack';
type TabGateDevice = Pick<DeviceCore, 'counts' | 'rackAssignment'>;
type TabGates = TabGateDevice & { passive: boolean };

const DEVICE_TABS: readonly ServerTab<DeviceTabGate>[] = [
  { name: 'Overview', segment: '' },
  { name: 'Interfaces', segment: 'interfaces', gate: 'interfaces' },
  { name: 'Console', segment: 'console', gate: 'console' },
  { name: 'Power', segment: 'power', gate: 'power' },
  { name: 'Front/Rear', segment: 'front-rear', gate: 'frontRear' },
  { name: 'Cables', segment: 'cables', gate: 'cables' },
  { name: 'Rack', segment: 'rack', gate: 'rack' },
  { name: 'Changelog', segment: 'changelog' },
  { name: 'Metadata', segment: 'metadata' },
];

/** An empty active device keeps its Interfaces tab, where interfaces get added. Passive hardware (patch panels,
 * rack brushes) has no network stack, so it shows the tab only when it has interfaces. */
export function showsInterfaces(device: Pick<DeviceCore, 'counts'>, passive = false): boolean {
  return !passive || device.counts.interfaces > 0;
}

const DEVICE_TAB_GATES: Record<DeviceTabGate, (gates: TabGates) => boolean> = {
  interfaces: (gates) => showsInterfaces(gates, gates.passive),
  console: ({ counts }) => counts.consolePorts + counts.consoleServerPorts > 0,
  power: ({ counts }) => counts.powerPorts + counts.powerOutlets > 0,
  frontRear: ({ counts }) => counts.frontPorts + counts.rearPorts > 0,
  cables: ({ counts }) => counts.cables > 0,
  rack: (device) => device.rackAssignment !== null,
};

/** The per-role device page tabs, minus the ones this device has nothing to show in. */
export function deviceTabs(device: TabGateDevice, { passive = false } = {}): ServerTab<DeviceTabGate>[] {
  return visibleTabs(DEVICE_TABS, { ...device, passive }, DEVICE_TAB_GATES);
}

const OWN_PAGE_SEGMENTS = new Set(['', 'interfaces', 'metadata']);

/** The shared tabs a device page with its own Overview, Interfaces and Metadata tabs adds: Console … Changelog. */
export function sharedDeviceTabs(device: TabGateDevice): ServerTab<DeviceTabGate>[] {
  return deviceTabs(device).filter((tab) => !OWN_PAGE_SEGMENTS.has(tab.segment));
}

/** A page's own tabs with the shared device tabs placed after its `after` tab, or at the end when it has none. */
export function withSharedDeviceTabs(tabs: readonly ServerTab[], device: TabGateDevice, after: string): ServerTab[] {
  const index = tabs.findIndex((tab) => tab.segment === after) + 1 || tabs.length;
  return [...tabs.slice(0, index), ...sharedDeviceTabs(device), ...tabs.slice(index)];
}

/** Device lists load one page of rows; say so when the device has more. */
export function withFirstPageNote(description: string, shown: number, total: number | undefined): string {
  return total !== undefined && total > shown ? `${description} Showing the first ${shown} of ${total}.` : description;
}
