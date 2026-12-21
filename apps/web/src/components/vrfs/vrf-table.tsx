import type { Vrf } from '@repo/api-client';
import { ServerDataTable } from '@repo/domain-ui/components/server-data-table';
import { TagChips } from '@repo/domain-ui/components/tag-chips';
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
import { TableTagFilter, useTagIdParam } from '~/components/tag-filter';
import { tsr } from '~/lib/api';

const columns: ServerColumnDef<Vrf>[] = [
  {
    id: 'name',
    accessorKey: 'name',
    header: 'Name',
    sortField: 'name',
    size: 220,
    cell: ({ row }) => <EntityChip kind="vrf" id={row.original.id} label={row.original.name} />,
  },
  {
    id: 'rd',
    accessorKey: 'rd',
    header: 'RD',
    sortField: 'rd',
    size: 130,
    cell: ({ row }) => (row.original.rd ? <span className="font-mono">{row.original.rd}</span> : <EmptyCell />),
  },
  {
    id: 'zone',
    header: 'Zone',
    size: 160,
    breakpoint: 'tablet',
    cell: ({ row }) => <SummaryChip kind="zone" summary={row.original.zone} />,
  },
  { id: 'prefixCount', accessorKey: 'prefixCount', header: 'Prefixes', size: 90, breakpoint: 'tablet' },
  { id: 'vlanCount', accessorKey: 'vlanCount', header: 'VLANs', size: 80, breakpoint: 'desktop' },
  { id: 'ipAddressCount', accessorKey: 'ipAddressCount', header: 'IPs', size: 80, breakpoint: 'desktop' },
  {
    id: 'ipRangeCount',
    accessorKey: 'ipRangeCount',
    header: 'IP ranges',
    size: 90,
    breakpoint: 'desktop',
    defaultHidden: true,
  },
  {
    id: 'tags',
    header: 'Tags',
    size: 160,
    breakpoint: 'desktop',
    cell: ({ row }) => <TagChips tags={row.original.tags} />,
  },
  {
    id: 'description',
    accessorKey: 'description',
    header: 'Description',
    defaultHidden: true,
    cell: ({ row }) => row.original.description || <EmptyCell />,
  },
];

/** `blankSlate` replaces the card when the unfiltered list is empty. */
export function VrfsTable({ blankSlate }: { blankSlate?: ReactNode }) {
  const filterFields = useZoneFilterFields();
  const table = useServerTable<Vrf>({ name: 'vrfs', columns, filterFields });
  const tagId = useTagIdParam();

  const { data, isPending, isLoading, isFetching } = tsr.listVrfs.useQuery({
    queryKey: ['vrfs', table.query, tagId],
    queryData: { query: { ...table.query, tagId: tagId.length ? tagId : undefined } },
    placeholderData: keepPreviousData,
  });
  const rows = data?.status === 200 ? data.body.data : [];
  const meta = data?.status === 200 ? data.body.meta : undefined;
  const hasFilters = Boolean(table.search) || table.activeFilters.length > 0 || tagId.length > 0;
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
              searchPlaceholder="Search by name, RD or description..."
              searchLabel="Search VRFs"
              searchableFields={['Name', 'RD', 'Description']}
              emptyMessage="No VRFs found"
              toolbar={<TableTagFilter objectType="VRF" updateSearch={table.updateSearch} />}
              onRowClick={(row) => table.openPanel(row.id)}
            />
          </CardContent>
        </Card>
      )}
      <EntityPanel
        kind="vrf"
        id={table.panelId}
        onClose={table.closePanel}
        onStep={(delta) => table.stepPanel(rows, delta)}
      />
    </>
  );
}
