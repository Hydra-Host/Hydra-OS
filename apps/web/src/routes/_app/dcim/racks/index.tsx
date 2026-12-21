import type { DcimRack } from '@repo/api-client';
import { DcimRackStatusSchema } from '@repo/api-client';
import { ListingTabs } from '@repo/domain-ui/components/listing-tabs';
import { RackSpaceBar, RackStatusBadge } from '@repo/domain-ui/components/rack-views';
import { ServerDataTable } from '@repo/domain-ui/components/server-data-table';
import { TagChips } from '@repo/domain-ui/components/tag-chips';
import type { ServerColumnDef } from '@repo/domain-ui/hooks/use-server-table';
import { useServerTable } from '@repo/domain-ui/hooks/use-server-table';
import { ButtonLink } from '@repo/ui/components/button-link';
import { Card, CardContent } from '@repo/ui/components/card';
import { PageHeader } from '@repo/ui/components/page-header';
import { useDocumentTitle } from '@repo/ui/hooks/use-document-title';
import type { FilterFieldConfig } from '@repo/ui/hooks/use-filters';
import { keepPreviousData } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { Plus } from 'lucide-react';
import { useMemo } from 'react';
import { EmptyCell } from '~/components/empty-cell';
import { EntityChip, entityIcon } from '~/components/entity-chip';
import { EntityPanel } from '~/components/entity-panel';
import { useZoneFilter } from '~/components/filter-fields';
import { SummaryChip } from '~/components/summary-chips';
import { TableTagFilter, useTagIdParam } from '~/components/tag-filter';
import { tsr } from '~/lib/api';
import { RACK_GROUP_TABS } from '~/lib/listing-tabs';

const RackIcon = entityIcon('rack');

const columns: ServerColumnDef<DcimRack>[] = [
  {
    id: 'name',
    accessorKey: 'name',
    header: 'Name',
    sortField: 'name',
    size: 240,
    cell: ({ row }) => <EntityChip kind="rack" id={row.original.id} label={row.original.name} />,
  },
  {
    id: 'facilityId',
    accessorKey: 'facilityId',
    header: 'Facility ID',
    sortField: 'facilityId',
    size: 100,
    cell: ({ row }) => row.original.facilityId ?? <EmptyCell />,
  },
  {
    id: 'zone',
    header: 'Zone',
    sortField: 'zone',
    size: 160,
    cell: ({ row }) => <SummaryChip kind="zone" summary={row.original.zone} />,
  },
  {
    id: 'status',
    accessorKey: 'status',
    header: 'Status',
    sortField: 'status',
    size: 110,
    cell: ({ row }) => <RackStatusBadge status={row.original.status} />,
  },
  {
    id: 'role',
    header: 'Role',
    sortField: 'role',
    size: 150,
    breakpoint: 'tablet',
    cell: ({ row }) => <SummaryChip kind="rackRole" summary={row.original.role} />,
  },
  {
    id: 'heightU',
    accessorKey: 'heightU',
    header: 'Height (U)',
    sortField: 'heightU',
    size: 90,
    breakpoint: 'tablet',
  },
  { id: 'deviceCount', accessorKey: 'deviceCount', header: 'Devices', size: 80, breakpoint: 'tablet' },
  {
    id: 'space',
    header: 'Space',
    size: 180,
    cell: ({ row }) => <RackSpaceBar rack={row.original} />,
  },
  {
    id: 'region',
    header: 'Region',
    size: 150,
    defaultHidden: true,
    cell: ({ row }) => <SummaryChip kind="region" summary={row.original.zone.region} />,
  },
  {
    id: 'organization',
    header: 'Organization',
    size: 160,
    defaultHidden: true,
    cell: ({ row }) => <SummaryChip kind="organization" summary={row.original.organization} />,
  },
  {
    id: 'tags',
    header: 'Tags',
    size: 160,
    defaultHidden: true,
    cell: ({ row }) => <TagChips tags={row.original.tags} />,
  },
];

function useRackFilterFields(): FilterFieldConfig[] {
  const zone = useZoneFilter();
  const roles = tsr.listDcimRackRoles.useQuery({
    queryKey: ['dcim-rack-roles', 'filter-options'],
    queryData: { query: { pageSize: 100 } },
  });
  return useMemo(
    () => [
      zone,
      { field: 'status', label: 'Status', type: 'enum', options: [...DcimRackStatusSchema.options] },
      {
        field: 'role',
        label: 'Role',
        type: 'enum',
        options: roles.data?.status === 200 ? roles.data.body.data.map((role) => role.name) : undefined,
      },
      { field: 'heightU', label: 'Height (U)', type: 'number' },
    ],
    [zone, roles.data],
  );
}

export const Route = createFileRoute('/_app/dcim/racks/')({
  component: RacksPage,
});

function RacksPage() {
  useDocumentTitle('Racks');
  const filterFields = useRackFilterFields();
  const table = useServerTable<DcimRack>({ name: 'racks', columns, filterFields });
  const tagId = useTagIdParam();

  const { data, isPending, isLoading, isFetching } = tsr.listDcimRacks.useQuery({
    queryKey: ['dcim-racks', table.query, tagId],
    queryData: { query: { ...table.query, tagId: tagId.length ? tagId : undefined } },
    placeholderData: keepPreviousData,
  });
  const rows = data?.status === 200 ? data.body.data : [];
  const meta = data?.status === 200 ? data.body.meta : undefined;
  const hasFilters = Boolean(table.search) || table.activeFilters.length > 0 || tagId.length > 0;
  const isBlankSlate = !isLoading && !isFetching && meta?.totalItems === 0 && !hasFilters;

  const createButton = (size?: 'sm') => (
    <ButtonLink size={size} to="/dcim/racks/create">
      <Plus className="mr-2 h-4 w-4" />
      Create Rack
    </ButtonLink>
  );

  return (
    <div className="space-y-6">
      <PageHeader
        title="Racks"
        description="Racks across your zones, with how full each one is."
        actions={createButton('sm')}
      >
        <ListingTabs tabs={RACK_GROUP_TABS} />
      </PageHeader>
      {isBlankSlate ? (
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-12">
            <RackIcon className="text-text-muted mb-4 h-12 w-12" />
            <h3 className="mb-2 text-lg font-semibold">No racks yet</h3>
            <p className="text-text-muted mb-6 max-w-sm text-center text-sm">
              Racks hold the devices of a zone, unit by unit.
            </p>
            {createButton()}
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent>
            <ServerDataTable
              table={table}
              data={rows}
              meta={meta}
              isPending={isPending}
              isFetching={isFetching && !isLoading}
              searchPlaceholder="Search by name, facility ID or description..."
              searchLabel="Search racks"
              searchableFields={['Name', 'Facility ID', 'Description']}
              emptyMessage="No racks found"
              toolbar={<TableTagFilter objectType="RACK" updateSearch={table.updateSearch} />}
              onRowClick={(row) => table.openPanel(row.id)}
            />
          </CardContent>
        </Card>
      )}
      <EntityPanel
        kind="rack"
        id={table.panelId}
        onClose={table.closePanel}
        onStep={(delta) => table.stepPanel(rows, delta)}
      />
    </div>
  );
}
