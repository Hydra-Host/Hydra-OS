import type { ConnectedEndpoint, Connection, DcimCableTerminationType } from '@repo/api-client';
import {
  PortCableCell,
  portConnectionChips,
  PortFarEndCell,
  type PortConnectionLinks,
} from '@repo/domain-ui/components/port-connection';
import { TERMINATION_KINDS } from '@repo/domain-ui/components/tag-counts';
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
import { ButtonLink } from '@repo/ui/components/button-link';
import {
  ConnectionCard as ConnectionCardView,
  ConnectionCell as ConnectionCellView,
} from '@repo/ui/components/connection-card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@repo/ui/components/dropdown-menu';
import { CABLE_PORT_SLUGS } from '@repo/utils';
import { Link, linkOptions } from '@tanstack/react-router';
import { MoreHorizontal, Route } from 'lucide-react';
import { useState } from 'react';
import { usePermissions } from '~/hooks/use-permissions';
import { tsr } from '~/lib/api';
import { EntityChip, type EntityKind } from './entity-chip';
import { EndOwnerChip } from './summary-chips';

export const portEntityKind: Record<DcimCableTerminationType, EntityKind> = TERMINATION_KINDS;

type TraceStart = { type: DcimCableTerminationType; id: string };

function traceLink(port: TraceStart) {
  return linkOptions({
    to: '/dcim/connections/trace/$portType/$portId',
    params: { portType: CABLE_PORT_SLUGS[port.type], portId: port.id },
  });
}

export function TraceButton({ port }: { port: TraceStart }) {
  return (
    <ButtonLink variant="outline" size="sm" {...traceLink(port)}>
      <Route className="mr-2 h-4 w-4" />
      Trace
    </ButtonLink>
  );
}

const links: PortConnectionLinks<ConnectedEndpoint> = { EntityChip, EndOwnerChip };

function chips(connection: Connection) {
  return portConnectionChips(connection, links);
}

/** A device port, or a circuit side (no device) that Connect prefills by its circuit. */
interface PortRef {
  type: DcimCableTerminationType;
  id: string;
  deviceId?: string;
  circuitId?: string;
}

interface ConnectionActionsProps {
  port: PortRef;
  connection: Connection;
  /** Called after any mutation succeeds; the owner refetches the port. */
  onChanged: () => void;
  /** Adds a Trace item, for rows that have no Trace button of their own. */
  withTrace?: boolean;
}

/** Cable actions for one port: Connect when free, Mark planned / connected and Disconnect when cabled. */
export function ConnectionActions({ port, connection, onChanged, withTrace }: ConnectionActionsProps) {
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const updateCable = tsr.updateDcimCable.useMutation({
    meta: { successMessage: 'Cable updated' },
    onSuccess: onChanged,
  });
  const deleteCable = tsr.deleteDcimCable.useMutation({
    meta: { successMessage: 'Cable disconnected' },
    onSuccess: () => {
      setConfirmDisconnect(false);
      onChanged();
    },
  });
  const { cable } = connection;
  const { gate } = usePermissions();
  const connect = gate('dcim', 'create');
  const mark = gate('dcim', 'update');
  const disconnect = gate('dcim', 'delete');
  const trace = withTrace && cable;
  const hasActions = trace || (cable ? mark.visible || disconnect.visible : connect.visible);
  if (!hasActions) return null;

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            className="h-8 w-8 p-0"
            aria-label="Connection actions"
            disabled={updateCable.isPending || deleteCable.isPending}
          >
            <MoreHorizontal className="h-4 w-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {trace ? (
            <>
              <DropdownMenuItem asChild>
                <Link {...traceLink(port)} className="w-full">
                  Trace
                </Link>
              </DropdownMenuItem>
              {mark.visible || disconnect.visible ? <DropdownMenuSeparator /> : null}
            </>
          ) : null}
          {cable ? (
            <>
              {mark.visible
                ? (['PLANNED', 'CONNECTED'] as const)
                    .filter((status) => status !== cable.status)
                    .map((status) => (
                      <DropdownMenuItem
                        key={status}
                        disabled={mark.disabled}
                        onClick={() => updateCable.mutate({ params: { id: cable.id }, body: { status } })}
                      >
                        Mark {status.toLowerCase()}
                      </DropdownMenuItem>
                    ))
                : null}
              {mark.visible && disconnect.visible ? <DropdownMenuSeparator /> : null}
              {disconnect.visible ? (
                <DropdownMenuItem
                  className="text-destructive"
                  disabled={disconnect.disabled}
                  onClick={() => setConfirmDisconnect(true)}
                >
                  Disconnect
                </DropdownMenuItem>
              ) : null}
            </>
          ) : (
            <DropdownMenuItem asChild disabled={connect.disabled}>
              <Link
                to="/dcim/cables/create"
                search={{ aDeviceId: port.deviceId, aCircuitId: port.circuitId, aType: port.type, aPortId: port.id }}
                className="w-full"
              >
                Connect
              </Link>
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {cable ? (
        <AlertDialog open={confirmDisconnect} onOpenChange={setConfirmDisconnect}>
          <AlertDialogContent className="sm:max-w-[425px]">
            <AlertDialogHeader>
              <AlertDialogTitle>Disconnect cable</AlertDialogTitle>
              <AlertDialogDescription>
                This deletes the cable and frees both ports. This action cannot be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={deleteCable.isPending}>Cancel</AlertDialogCancel>
              <Button
                variant="destructive"
                onClick={() => deleteCable.mutate({ params: { id: cable.id }, body: {} })}
                disabled={deleteCable.isPending}
              >
                Disconnect
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </>
  );
}

interface ConnectionCardProps {
  port: PortRef;
  connection: Connection;
  /** Interfaces only: current `markConnected` flag; renders the toggle when given. */
  markConnected?: boolean;
  /** Called after any mutation succeeds; the owner refetches the port. */
  onChanged: () => void;
}

/** Connection card for a port detail page: chips from `connectedEndpoint`, cable actions wired to the API. */
export function ConnectionCard({ port, connection, markConnected, onChanged }: ConnectionCardProps) {
  const updateInterface = tsr.updateDcimInterface.useMutation({
    meta: { successMessage: 'Interface updated' },
    onSuccess: onChanged,
  });
  const { can } = usePermissions();

  return (
    <ConnectionCardView
      pathStatus={connection.pathStatus}
      cableStatus={connection.cable?.status}
      {...chips(connection)}
      markConnected={
        markConnected === undefined
          ? undefined
          : {
              checked: markConnected,
              disabled: updateInterface.isPending || !can('dcim', 'update'),
              onCheckedChange: (checked) =>
                updateInterface.mutate({ params: { id: port.id }, body: { markConnected: checked } }),
            }
      }
      trace={connection.cable ? <TraceButton port={port} /> : undefined}
      actions={<ConnectionActions port={port} connection={connection} onChanged={onChanged} />}
    />
  );
}

/** Table-cell form: cable chip · far device › far port. */
export function ConnectionCell({ connection }: { connection: Connection }) {
  return <ConnectionCellView pathStatus={connection.pathStatus} {...chips(connection)} />;
}

/** The cable chip alone, for a table's Cable column. */
export function CableCell({ connection }: { connection: Connection }) {
  return <PortCableCell connection={connection} links={links} />;
}

/** Far device › far port, for a table's Far end column; a far PDU adds whether it is switchable. */
export function FarEndCell({ connection }: { connection: Connection }) {
  return <PortFarEndCell connection={connection} links={links} />;
}
