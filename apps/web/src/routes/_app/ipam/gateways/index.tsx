import type { Gateway } from '@repo/api-client';
import { ListingTabs } from '@repo/domain-ui/components/listing-tabs';
import { ServerDataTable } from '@repo/domain-ui/components/server-data-table';
import type { ServerColumnDef } from '@repo/domain-ui/hooks/use-server-table';
import { useServerTable } from '@repo/domain-ui/hooks/use-server-table';
import { ButtonLink } from '@repo/ui/components/button-link';
import { Card, CardContent } from '@repo/ui/components/card';
import { PageHeader } from '@repo/ui/components/page-header';
import { useDocumentTitle } from '@repo/ui/hooks/use-document-title';
import { keepPreviousData } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { Plus } from 'lucide-react';
import { EmptyCell } from '~/components/empty-cell';
import { EntityChip, entityIcon } from '~/components/entity-chip';
import { EntityPanel } from '~/components/entity-panel';
import { useZoneFilterFields } from '~/components/filter-fields';
import { AddressChip, SummaryChip } from '~/components/summary-chips';
import { tsr } from '~/lib/api';
import { ADDRESSING_GROUP_TABS } from '~/lib/listing-tabs';

const GatewayIcon = entityIcon('gateway');

const columns: ServerColumnDef<Gateway>[] = [
  {
    id: 'gatewayIp',
    header: 'Gateway IP',
    size: 200,
    cell: ({ row }) => <AddressChip summary={row.original.gatewayIp} />,
  },
  {
    id: 'prefix',
    header: 'Prefix',
    size: 200,
    cell: ({ row }) => <EntityChip kind="prefix" id={row.original.prefix.id} label={row.original.prefix.prefix} />,
  },
  {
    id: 'vrf',
    header: 'VRF',
    cell: ({ row }) => (
      <SummaryChip
        kind="vrf"
        summary={row.original.vrf}
        empty={<span className="text-muted-foreground">Global</span>}
      />
    ),
  },
  {
    id: 'routingPriority',
    accessorKey: 'routingPriority',
    header: 'Routing Priority',
    size: 130,
    cell: ({ row }) => <span className="tabular-nums">{row.original.routingPriority ?? <EmptyCell />}</span>,
  },
  {
    id: 'createdAt',
    header: 'Created',
    sortField: 'createdAt',
    breakpoint: 'desktop',
    size: 110,
    cell: ({ row }) => (
      <span className="text-muted-foreground text-sm">{new Date(row.original.createdAt).toLocaleDateString()}</span>
    ),
  },
];

export const Route = createFileRoute('/_app/ipam/gateways/')({
  component: GatewaysPage,
});

function GatewaysPage() {
  useDocumentTitle('Gateways');
  const filterFields = useZoneFilterFields();
  const table = useServerTable<Gateway>({ name: 'gateways', columns, filterFields });
  const { data, isPending, isLoading, isFetching } = tsr.listGateways.useQuery({
    queryKey: ['gateways', table.query],
    queryData: { query: table.query },
    placeholderData: keepPreviousData,
  });
  const rows = data?.status === 200 ? data.body.data : [];
  const meta = data?.status === 200 ? data.body.meta : undefined;
  const hasFilters = Boolean(table.search) || table.activeFilters.length > 0;
  const isBlankSlate = !isLoading && !isFetching && meta?.totalItems === 0 && !hasFilters;

  const createButton = (
    <ButtonLink to="/ipam/gateways/create">
      <Plus className="mr-2 h-4 w-4" />
      Create Gateway
    </ButtonLink>
  );

  return (
    <div className="space-y-6">
      <PageHeader
        title="Gateways"
        description="Default-gateway addresses for each prefix, scoped to a VRF or the global table."
        actions={createButton}
      >
        <ListingTabs tabs={ADDRESSING_GROUP_TABS} />
      </PageHeader>
      {isBlankSlate ? (
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-12">
            <GatewayIcon className="text-text-muted mb-4 h-12 w-12" />
            <h3 className="mb-2 text-lg font-semibold">No gateways yet</h3>
            <p className="text-text-muted mb-6 max-w-sm text-center text-sm">
              Pick an address inside a prefix to act as its default gateway.
            </p>
            {createButton}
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
              searchPlaceholder="Search gateways..."
              searchLabel="Search gateways"
              searchableFields={['VRF']}
              emptyMessage="No gateways found"
              onRowClick={(row) => table.openPanel(row.id)}
            />
          </CardContent>
        </Card>
      )}
      <EntityPanel
        kind="gateway"
        id={table.panelId}
        onClose={table.closePanel}
        onStep={(delta) => table.stepPanel(rows, delta)}
      />
    </div>
  );
}
