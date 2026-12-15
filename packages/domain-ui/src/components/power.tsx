import {
  type ConnectedPdu,
  DcimFeedLegPhaseSchema,
  type DcimFeedSide,
  type DcimPowerOutletType,
  type DcimPowerPortType,
} from '@repo/api-client';
import { Badge } from '@repo/ui/components/badge';
import { ChipAnchor } from '@repo/ui/components/link-chip';
import { pduWebUiUrl } from '@repo/utils';
import { ExternalLink } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';

type BadgeVariant = ComponentProps<typeof Badge>['variant'];
type Option = { value: string; label: string };

// The DC team colour-codes redundant feeds: A is the red circuit, B the blue one.
const FEED_SIDE: Record<DcimFeedSide, { label: string; variant: BadgeVariant }> = {
  A: { label: 'Feed A', variant: 'offline' },
  B: { label: 'Feed B', variant: 'info' },
};

export const FEED_SIDE_OPTIONS = Object.entries(FEED_SIDE).map(([value, { label }]) => ({ value, label }));

export function FeedSideBadge({ side }: { side: DcimFeedSide }) {
  const { label, variant } = FEED_SIDE[side];
  return <Badge variant={variant}>{label}</Badge>;
}

const POWER_PORT_TYPES: Record<DcimPowerPortType, string> = {
  IEC_C14: 'IEC C14',
  IEC_C20: 'IEC C20',
  NEMA_515P: 'NEMA 5-15P',
  NEMA_L630P: 'NEMA L6-30P',
  OTHER: 'Other',
};

const POWER_OUTLET_TYPES: Record<DcimPowerOutletType, string> = {
  IEC_C13: 'IEC C13',
  IEC_C19: 'IEC C19',
  NEMA_515R: 'NEMA 5-15R',
  NEMA_L630R: 'NEMA L6-30R',
  OTHER: 'Other',
};

export const POWER_PORT_TYPE_OPTIONS: Option[] = Object.entries(POWER_PORT_TYPES).map(([value, label]) => ({
  value,
  label,
}));

export const POWER_OUTLET_TYPE_OPTIONS: Option[] = Object.entries(POWER_OUTLET_TYPES).map(([value, label]) => ({
  value,
  label,
}));

export const FEED_LEG_PHASE_OPTIONS: Option[] = DcimFeedLegPhaseSchema.options.map((phase) => ({
  value: phase,
  label: `Phase ${phase}`,
}));

export function optionLabel(options: Option[], value: string | null): string | null {
  return value ? (options.find((option) => option.value === value)?.label ?? value) : null;
}

export function wattsLabel(watts: number | null): string | null {
  return watts === null ? null : `${watts.toLocaleString()} W`;
}

/** Whether a far-end PDU is switchable, with a new-tab link to its web UI when it is; nothing when unknown. */
export function PduSwitchable({ pdu }: { pdu: ConnectedPdu }) {
  if (pdu.switchable === false) {
    return (
      <Badge variant="outline" size="sm">
        Not switchable
      </Badge>
    );
  }
  if (pdu.switchable !== true) return null;
  const url = pduWebUiUrl(pdu);
  return (
    <>
      <Badge variant="success" size="sm">
        Switchable
      </Badge>
      {url && (
        <ChipAnchor
          icon={ExternalLink}
          label="PDU UI"
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
        />
      )}
    </>
  );
}

/** A far end with whether its PDU is switchable after it; the far end alone when it is not a PDU. */
export function WithPduSwitchable({ end, pdu }: { end: ReactNode; pdu: ConnectedPdu | undefined }) {
  if (!pdu) return end;
  return (
    <span className="inline-flex max-w-full min-w-0 flex-wrap items-center gap-2">
      {end}
      <PduSwitchable pdu={pdu} />
    </span>
  );
}
