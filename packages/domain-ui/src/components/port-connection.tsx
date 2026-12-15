import type { ConnectedPdu, DcimCableTerminationType } from '@repo/api-client';
import { farEnd } from '@repo/ui/components/connection-card';
import { cableLabel } from '@repo/utils';
import type { ComponentType } from 'react';
import { WithPduSwitchable } from './power';
import { TERMINATION_KINDS } from './tag-counts';

interface FarEndpoint {
  port: { id: string; name: string; type: DcimCableTerminationType };
  pdu?: ConnectedPdu;
}

interface PortConnection<E extends FarEndpoint> {
  cable: { id: string; label: string | null } | null;
  connectedEndpoint: E | null;
}

type PortChipKind = 'cable' | (typeof TERMINATION_KINDS)[DcimCableTerminationType];

/** The app's chips, which carry its routes: entity chips, and the far device or circuit chip. */
export interface PortConnectionLinks<E extends FarEndpoint> {
  EntityChip: ComponentType<{ kind: PortChipKind; id: string; label: string }>;
  EndOwnerChip: ComponentType<{ end: E }>;
}

interface PortCellProps<E extends FarEndpoint> {
  connection: PortConnection<E>;
  links: PortConnectionLinks<E>;
}

/** Cable, far device and far port chips of a port's connection. */
export function portConnectionChips<E extends FarEndpoint>(
  { cable, connectedEndpoint: far }: PortConnection<E>,
  { EntityChip, EndOwnerChip }: PortConnectionLinks<E>,
) {
  return {
    cable: cable ? <EntityChip kind="cable" id={cable.id} label={cableLabel(cable)} /> : undefined,
    device: far ? <EndOwnerChip end={far} /> : undefined,
    port: far ? (
      <EntityChip kind={TERMINATION_KINDS[far.port.type]} id={far.port.id} label={far.port.name} />
    ) : undefined,
  };
}

function EmptyCell() {
  return <span className="text-text-muted">—</span>;
}

/** The cable chip alone, for a table's Cable column. */
export function PortCableCell<E extends FarEndpoint>({ connection, links }: PortCellProps<E>) {
  return portConnectionChips(connection, links).cable ?? <EmptyCell />;
}

/** Far device › far port, for a table's Far end column; a far PDU adds whether it is switchable. */
export function PortFarEndCell<E extends FarEndpoint>({ connection, links }: PortCellProps<E>) {
  const end = farEnd(portConnectionChips(connection, links));
  return end ? <WithPduSwitchable end={end} pdu={connection.connectedEndpoint?.pdu} /> : <EmptyCell />;
}
