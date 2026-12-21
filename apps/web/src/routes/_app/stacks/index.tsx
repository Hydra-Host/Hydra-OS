import type { StackSummary } from '@repo/api-client';
import { ServerDataTable } from '@repo/domain-ui/components/server-data-table';
import type { ServerColumnDef } from '@repo/domain-ui/hooks/use-server-table';
import { useServerTable } from '@repo/domain-ui/hooks/use-server-table';
import { ButtonLink } from '@repo/ui/components/button-link';
import { Card, CardContent } from '@repo/ui/components/card';
import { PageHeader } from '@repo/ui/components/page-header';
import { useDocumentTitle } from '@repo/ui/hooks/use-document-title';
import { keepPreviousData } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { Boxes, Plus } from 'lucide-react';
import { useZoneFilterFields } from '~/components/filter-fields';
import { tsr } from '~/lib/api';

import { StackPhaseBadge } from './-phase-badge';

const columns: ServerColumnDef<StackSummary>[] = [
  {
    id: 'name',
    accessorKey: 'name',
    header: 'Name',
    sortField: 'name',
    size: 240,
    cell: ({ row }) => <span className="text-sm font-medium">{row.original.name}</span>,
  },
  {
    id: 'phase',
    header: 'Phase',
    sortField: 'phase',
    size: 130,
    cell: ({ row }) => <StackPhaseBadge phase={row.original.phase} />,
  },
  {
    id: 'hosts',
    header: 'Hosts',
    size: 110,
    cell: ({ row }) => <span className="text-muted-foreground text-sm">{row.original.hostCount}</span>,
  },
  {
    id: 'roles',
    header: 'Roles',
    size: 90,
    breakpoint: 'desktop',
    cell: ({ row }) => <span className="text-muted-foreground text-sm">{row.original.roleCount}</span>,
  },
  {
    id: 'updatedAt',
    header: 'Updated',
    sortField: 'updatedAt',
    size: 120,
    breakpoint: 'desktop',
    cell: ({ row }) => (
      <span className="text-muted-foreground text-sm">
        {row.original.updatedAt ? new Date(row.original.updatedAt).toLocaleDateString() : '—'}
      </span>
    ),
  },
];

export const Route = createFileRoute('/_app/stacks/')({
  staticData: { breadcrumb: 'Stacks' },
  component: StacksPage,
});

function StacksPage() {
  useDocumentTitle('Stacks');
  const navigate = useNavigate();
  const filterFields = useZoneFilterFields();
  const table = useServerTable<StackSummary>({ name: 'stacks', columns, filterFields });

  const query = tsr.getStacks.useQuery({
    queryKey: ['stacks', table.query],
    queryData: { query: table.query },
    placeholderData: keepPreviousData,
  });

  const rows = query.data?.status === 200 ? query.data.body.data : [];
  const meta = query.data?.status === 200 ? query.data.body.meta : undefined;
  const hasFilters = Boolean(table.search) || table.activeFilters.length > 0;
  const isBlankSlate = !query.isLoading && !query.isFetching && meta?.totalItems === 0 && !hasFilters;

  const createButton = (size?: 'sm') => (
    <ButtonLink size={size} to="/stacks/create">
      <Plus className="mr-2 h-4 w-4" />
      New Stack
    </ButtonLink>
  );

  return (
    <div className="space-y-6">
      <PageHeader
        title="Stacks"
        description="Declared infrastructure that the hub keeps reconciled."
        actions={createButton('sm')}
      />
      {isBlankSlate ? (
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-12">
            <Boxes className="text-text-muted mb-4 h-12 w-12" />
            <h3 className="mb-2 text-lg font-semibold">No stacks yet</h3>
            <p className="text-text-muted mb-6 max-w-sm text-center text-sm">
              A stack declares hosts and roles; the hub keeps them reconciled.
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
              isPending={query.isPending}
              isFetching={query.isFetching && !query.isLoading}
              searchPlaceholder="Search stacks..."
              searchLabel="Search stacks"
              emptyMessage="No stacks found"
              onRowClick={(row) => {
                void navigate({ to: '/stacks/$stackId', params: { stackId: row.id } });
              }}
            />
          </CardContent>
        </Card>
      )}
    </div>
  );
}
