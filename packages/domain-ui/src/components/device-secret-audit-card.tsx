import type { DeviceSecretAuditEvent, PaginationMeta } from '@repo/api-client';
import { Badge } from '@repo/ui/components/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@repo/ui/components/card';
import { ClickToCopyString } from '@repo/ui/components/click-to-copy-string';
import type { ReactNode } from 'react';
import type { ServerColumnDef, useServerTable } from '../hooks/use-server-table';
import { deviceRoleLabel } from './rack-views';
import { ServerDataTable } from './server-data-table';

// Display only: the stored actor type is unchanged; the column prints the zone controller label.
function actorTypeLabel(actorType: DeviceSecretAuditEvent['actorType']) {
  return actorType === 'BRIDGE' ? deviceRoleLabel('Bridge').toUpperCase() : actorType;
}

function eventVariant(event: DeviceSecretAuditEvent['event']): 'default' | 'secondary' | 'destructive' | 'outline' {
  switch (event) {
    case 'WRITE':
    case 'UPDATE':
      return 'default';
    case 'REVEAL_REQUESTED':
    case 'DISPATCH':
      return 'secondary';
    case 'INVALIDATED':
    case 'REVEAL_FAILED':
      return 'destructive';
    case 'REVEAL_DELIVERED':
      return 'outline';
  }
}

export const deviceSecretAuditColumns: ServerColumnDef<DeviceSecretAuditEvent>[] = [
  {
    id: 'createdAt',
    header: 'When',
    cell: ({ row }) => (
      <span className="text-muted-foreground text-sm">{new Date(row.original.createdAt).toLocaleString()}</span>
    ),
  },
  {
    id: 'event',
    header: 'Event',
    cell: ({ row }) => <Badge variant={eventVariant(row.original.event)}>{row.original.event}</Badge>,
  },
  {
    id: 'purpose',
    header: 'Purpose / version',
    cell: ({ row }) => (
      <span className="text-sm">
        {row.original.purpose ?? '--'}
        {row.original.version != null ? ` v${row.original.version}` : ''}
      </span>
    ),
  },
  {
    id: 'actor',
    header: 'Actor',
    cell: ({ row }) => {
      const label = row.original.actorDisplay ?? row.original.actor;
      return (
        <span className="text-sm">
          <span className="text-muted-foreground">{actorTypeLabel(row.original.actorType)}</span>
          {label ? ` · ${label}` : ''}
        </span>
      );
    },
  },
  {
    id: 'requestId',
    header: 'Request ID',
    cell: ({ row }) =>
      row.original.requestId ? (
        <ClickToCopyString value={row.original.requestId} truncate maxWidth="160px" />
      ) : (
        <span className="text-muted-foreground">--</span>
      ),
  },
];

interface DeviceSecretAuditCardProps {
  table: ReturnType<typeof useServerTable<DeviceSecretAuditEvent>>;
  rows: DeviceSecretAuditEvent[];
  meta?: PaginationMeta;
  isPending: boolean;
  /** Shown in place of the table when the app's query failed. */
  error?: ReactNode;
}

/** The device-secret audit timeline both apps render; each app owns the query and passes the page in. */
export function DeviceSecretAuditCard({ table, rows, meta, isPending, error }: DeviceSecretAuditCardProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Audit Timeline</CardTitle>
        <CardDescription>
          Device-secret lifecycle events, newest first. The request ID correlates a reveal request with its dispatch and
          delivery rows.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {error ?? (
          <ServerDataTable
            table={table}
            data={rows}
            meta={meta}
            isPending={isPending}
            emptyMessage="No device-secret audit events for this device"
          />
        )}
      </CardContent>
    </Card>
  );
}
