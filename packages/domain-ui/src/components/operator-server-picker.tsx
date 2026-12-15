import type { OperatorServer } from '@repo/api-client';
import { Badge } from '@repo/ui/components/badge';
import { Button } from '@repo/ui/components/button';
import { Checkbox } from '@repo/ui/components/checkbox';
import { Link2, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useOperatorServers } from '../hooks/use-operator-servers';
import { useServerTable, type ServerColumnDef } from '../hooks/use-server-table';
import { QueryError } from './query-error';
import { ServerDataTable } from './server-data-table';

type ChipInfo = Pick<OperatorServer, 'name' | 'zoneName'>;

const NO_LOCKED_IDS: ReadonlySet<string> = new Set();

export function OperatorServerPicker({
  tableName,
  enabled,
  disabledMessage,
  selectedIds,
  onChange,
  lockedIds = NO_LOCKED_IDS,
  lockedLabel = 'Locked',
}: {
  tableName: string;
  enabled: boolean;
  disabledMessage: string;
  selectedIds: readonly string[];
  onChange(selectedIds: string[]): void;
  lockedIds?: ReadonlySet<string>;
  lockedLabel?: string;
}) {
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  // a chip keeps the name of a server after its row leaves the page
  const [pickedInfo, setPickedInfo] = useState<ReadonlyMap<string, ChipInfo>>(new Map());

  const columns = useMemo<ServerColumnDef<OperatorServer>[]>(
    () => [
      {
        id: 'select',
        size: 32,
        enableSorting: false,
        enableHiding: false,
        header: () => null,
        cell: ({ row }) => {
          const { id, name, zoneName } = row.original;
          if (lockedIds.has(id)) {
            return (
              <span
                role="img"
                aria-label={lockedLabel}
                title={lockedLabel}
                className="flex items-center justify-center text-green-600"
              >
                <Link2 className="h-4 w-4" />
              </span>
            );
          }
          return (
            <Checkbox
              checked={selectedSet.has(id)}
              onCheckedChange={(checked) => {
                if (checked === true) {
                  if (selectedSet.has(id)) return;
                  setPickedInfo((prev) => new Map(prev).set(id, { name, zoneName }));
                  onChange([...selectedIds, id]);
                } else {
                  onChange(selectedIds.filter((value) => value !== id));
                }
              }}
              aria-label={`Select ${name}`}
            />
          );
        },
      },
      {
        id: 'identifier',
        header: 'ID',
        cell: ({ row }) => (
          <div className="flex flex-col font-mono text-xs leading-tight">
            <span className="text-text-primary">{row.original.id}</span>
          </div>
        ),
      },
      {
        id: 'name',
        header: 'Device Name',
        cell: ({ row }) => <span className="text-sm font-medium">{row.original.name}</span>,
      },
      {
        id: 'gpu',
        header: 'GPU',
        cell: ({ row }) => {
          const { gpuModel, gpuCount } = row.original;
          if (!gpuModel) return <span className="text-muted-foreground">—</span>;
          return (
            <span className="text-sm">
              {gpuModel}
              {gpuCount ? ` ×${gpuCount}` : ''}
            </span>
          );
        },
      },
      {
        id: 'zone',
        header: 'Zone',
        breakpoint: 'tablet',
        cell: ({ row }) => <span className="text-muted-foreground text-sm">{row.original.zoneName || '—'}</span>,
      },
    ],
    [selectedIds, selectedSet, lockedIds, lockedLabel, onChange],
  );

  const table = useServerTable<OperatorServer>({ name: tableName, columns });
  const servers = useOperatorServers(table.query, enabled);

  if (!enabled) {
    return (
      <div className="text-muted-foreground rounded-md border border-dashed px-4 py-8 text-center text-sm">
        {disabledMessage}
      </div>
    );
  }

  const chipInfo = (id: string): ChipInfo | undefined =>
    pickedInfo.get(id) ?? servers.devices.find((device) => device.id === id);

  return (
    <div className="space-y-3">
      {selectedIds.length === 0 ? (
        <p className="text-muted-foreground text-sm">No devices selected.</p>
      ) : (
        <div className="bg-muted/30 space-y-2 rounded-md border p-3">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium">
              {selectedIds.length} device{selectedIds.length === 1 ? '' : 's'} selected
            </span>
            <Button type="button" variant="ghost" size="sm" onClick={() => onChange([])}>
              <X className="mr-1 h-3.5 w-3.5" />
              Clear all
            </Button>
          </div>
          <div className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto">
            {selectedIds.map((id) => {
              const info = chipInfo(id);
              const label = info?.name ?? `${id.slice(0, 8)}…`;
              const suffix = info?.zoneName ? info.zoneName : id.slice(0, 8);
              return (
                <Badge key={id} variant="secondary" className="gap-1.5 py-1 pr-1 pl-2 text-xs font-normal">
                  <span className="font-medium">{label}</span>
                  <span className="text-muted-foreground font-mono">{suffix}</span>
                  <button
                    type="button"
                    onClick={() => onChange(selectedIds.filter((value) => value !== id))}
                    className="hover:bg-background/50 ml-0.5 rounded p-0.5"
                    aria-label={`Remove ${label}`}
                  >
                    <X className="h-3 w-3" />
                  </button>
                </Badge>
              );
            })}
          </div>
        </div>
      )}

      {servers.error ? <QueryError error={servers.error} resource="servers" /> : null}
      <ServerDataTable
        table={table}
        data={servers.devices}
        meta={servers.meta}
        isPending={servers.isPending}
        isFetching={servers.isFetching && !servers.isPending}
        searchPlaceholder="Search devices..."
        searchLabel="Search devices"
        emptyMessage="No devices match your search."
      />
    </div>
  );
}
