import type { AsnSummary, CircuitSummary, DeviceRoleSummary, IpAddressSummary } from '@repo/api-client';
import { deviceKindForRole } from '@repo/domain-ui/components/tag-counts';
import { ChipAnchor } from '@repo/ui/components/link-chip';
import { asdot, asnLabel } from '@repo/utils';
import { ExternalLink } from 'lucide-react';
import type { ReactNode } from 'react';
import { EmptyCell } from '~/components/empty-cell';
import { EntityChip, EntityFact, type EntityKind } from '~/components/entity-chip';

interface ChipProps<T> {
  summary: T | null;
  /** Rendered for a missing value; defaults to the table dash, pass `null` where the surrounding row supplies its own. */
  empty?: ReactNode;
}

export function SummaryChip({
  kind,
  summary,
  empty = <EmptyCell />,
}: ChipProps<{ id: string; name: string }> & { kind: EntityKind }) {
  return summary ? <EntityChip kind={kind} id={summary.id} label={summary.name} /> : empty;
}

export function DeviceChip({ summary, empty = <EmptyCell /> }: ChipProps<DeviceRoleSummary>) {
  return summary ? <EntityChip kind={deviceKindForRole(summary.role)} id={summary.id} label={summary.name} /> : empty;
}

/** Header fact box for a device, linking to its role page. */
export function DeviceFact({ label = 'Device', summary }: { label?: string; summary: DeviceRoleSummary | null }) {
  return <EntityFact label={label} kind={deviceKindForRole(summary?.role)} target={summary} />;
}

export function CircuitChip({ summary, empty = <EmptyCell /> }: ChipProps<CircuitSummary>) {
  return summary ? <EntityChip kind="circuit" id={summary.id} label={summary.cid} /> : empty;
}

export function EndOwnerChip({
  end,
  empty = <EmptyCell />,
}: {
  end: { device: DeviceRoleSummary | null; circuit: CircuitSummary | null } | null;
  empty?: ReactNode;
}) {
  if (end?.circuit) return <CircuitChip summary={end.circuit} />;
  return <DeviceChip summary={end?.device ?? null} empty={empty} />;
}

/** Links to the IP address page, or to `webUiUrl` in a new tab when the device serves a web UI there. */
export function AddressChip({
  summary,
  empty = <EmptyCell />,
  webUiUrl,
}: ChipProps<IpAddressSummary> & { webUiUrl?: string | null }) {
  if (!summary) return empty;
  if (webUiUrl) {
    return (
      <ChipAnchor
        icon={ExternalLink}
        label={summary.address}
        href={webUiUrl}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => e.stopPropagation()}
      />
    );
  }
  return <EntityChip kind="ipAddress" id={summary.id} label={summary.address} />;
}

/** Asplain (`AS4200001006`) with the asdot form (`64086.60910`) as the trailing detail for 4-byte numbers. */
export function AsnChip({ summary, empty = <EmptyCell /> }: ChipProps<AsnSummary>) {
  return summary ? (
    <EntityChip kind="asn" id={summary.id} label={asnLabel(summary.asn)} secondary={asdot(summary.asn) ?? undefined} />
  ) : (
    empty
  );
}
