import type { VlanGroup } from '@repo/api-client';
import { ServerDataTable } from '@repo/domain-ui/components/server-data-table';
import type { ServerColumnDef } from '@repo/domain-ui/hooks/use-server-table';
import { useServerTable } from '@repo/domain-ui/hooks/use-server-table';
import { Card, CardContent } from '@repo/ui/components/card';
import { keepPreviousData } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { EmptyCell } from '~/components/empty-cell';
import { EntityChip } from '~/components/entity-chip';
import { EntityPanel } from '~/components/entity-panel';
import { useZoneFilterFields } from '~/components/filter-fields';
import { SummaryChip } from '~/components/summary-chips';
import { tsr } from '~/lib/api';
import { vidRange } from './vlan-group-format';

const columns: ServerColumnDef<VlanGroup>[] = [
  {
    id: 'name',
    accessorKey: 'name',
    header: 'Name',
    sortField: 'name',
    size: 220,
    cell: ({ row }) => <EntityChip kind="vlanGroup" id={row.original.id} label={row.original.name} />,
  },
  {
    id: 'zone',
    header: 'Zone',
    size: 180,
    cell: ({ row }) => <SummaryChip kind="zone" summary={row.original.zone} empty="Global" />,
  },
  { id: 'vlanCount', accessorKey: 'vlanCount', header: 'VLANs', size: 90, breakpoint: 'tablet' },
  {
    id: 'vidRange',
    header: 'VID range',
    sortField: 'minVid',
    size: 130,
    breakpoint: 'tablet',
    cell: ({ row }) => <span className="font-mono">{vidRange(row.original)}</span>,
  },
  {
    id: 'description',
    accessorKey: 'description',
    header: 'Description',
    breakpoint: 'desktop',
    cell: ({ row }) => row.original.description || <EmptyCell />,
  },
];

export function VlanGroupsTable({ blankSlate }: { blankSlate?: ReactNode }) {
  const filterFields = useZoneFilterFields();
  const table = useServerTable<VlanGroup>({ name: 'vlan-groups', columns, filterFields });

  const { data, isPending, isLoading, isFetching } = tsr.listVlanGroups.useQuery({
    queryKey: ['vlan-groups', table.query],
    queryData: { query: table.query },
    placeholderData: keepPreviousData,
  });
  const rows = data?.status === 200 ? data.body.data : [];
  const meta = data?.status === 200 ? data.body.meta : undefined;
  const hasFilters = Boolean(table.search) || table.activeFilters.length > 0;
  const isBlankSlate = blankSlate && !isLoading && !isFetching && meta?.totalItems === 0 && !hasFilters;

  return (
    <>
      {isBlankSlate ? (
        blankSlate
      ) : (
        <Card>
          <CardContent>
            <ServerDataTable
              table={table}
              data={rows}
              meta={meta}
              isPending={isPending}
              isFetching={isFetching && !isLoading}
              searchPlaceholder="Search by name or description..."
              searchLabel="Search VLAN groups"
              searchableFields={['Name', 'Description']}
              emptyMessage="No VLAN groups found"
              onRowClick={(row) => table.openPanel(row.id)}
            />
          </CardContent>
        </Card>
      )}
      <EntityPanel
        kind="vlanGroup"
        id={table.panelId}
        onClose={table.closePanel}
        onStep={(delta) => table.stepPanel(rows, delta)}
      />
    </>
  );
}
