import { CircuitTerminationSideSchema, type CircuitTerminationWithCircuit } from '@repo/api-client';
import { circuitRateLabel } from '@repo/domain-ui/components/circuit-badges';
import { ListingTabs } from '@repo/domain-ui/components/listing-tabs';
import { ServerDataTable } from '@repo/domain-ui/components/server-data-table';
import { enumFilter, textFilter } from '@repo/domain-ui/filter-fields';
import type { ServerColumnDef } from '@repo/domain-ui/hooks/use-server-table';
import { useServerTable } from '@repo/domain-ui/hooks/use-server-table';
import { Card, CardContent } from '@repo/ui/components/card';
import { PageHeader } from '@repo/ui/components/page-header';
import { useDocumentTitle } from '@repo/ui/hooks/use-document-title';
import { keepPreviousData } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useMemo } from 'react';

import { EmptyCell } from '~/components/empty-cell';
import { EntityChip } from '~/components/entity-chip';
import { EntityPanel } from '~/components/entity-panel';
import { useProviderFilter, useProviderNetworkFilter, useZoneFilter } from '~/components/filter-fields';
import { CircuitChip, SummaryChip } from '~/components/summary-chips';
import { tsr } from '~/lib/api';
import { CIRCUIT_GROUP_TABS } from '~/lib/listing-tabs';

const columns: ServerColumnDef<CircuitTerminationWithCircuit>[] = [
  {
    id: 'circuit',
    header: 'Circuit',
    sortField: 'circuit',
    size: 240,
    enableHiding: false,
    cell: ({ row }) => <CircuitChip summary={row.original.circuit} />,
  },
  { id: 'side', accessorKey: 'termSide', header: 'Side', sortField: 'side', size: 80 },
  {
    id: 'provider',
    header: 'Provider',
    size: 180,
    cell: ({ row }) => (
      <EntityChip kind="provider" id={row.original.circuit.provider.id} label={row.original.circuit.provider.name} />
    ),
  },
  {
    id: 'providerNetwork',
    header: 'Provider network',
    size: 180,
    cell: ({ row }) => <SummaryChip kind="providerNetwork" summary={row.original.providerNetwork} />,
  },
  {
    id: 'zone',
    header: 'Zone',
    size: 180,
    cell: ({ row }) => <SummaryChip kind="zone" summary={row.original.zone} />,
  },
  {
    id: 'portSpeed',
    header: 'Port speed',
    sortField: 'portSpeed',
    size: 120,
    breakpoint: 'tablet',
    cell: ({ row }) => circuitRateLabel(row.original.portSpeed) ?? <EmptyCell />,
  },
  {
    id: 'upstreamSpeed',
    header: 'Upstream speed',
    sortField: 'upstreamSpeed',
    size: 140,
    breakpoint: 'desktop',
    cell: ({ row }) => circuitRateLabel(row.original.upstreamSpeed) ?? <EmptyCell />,
  },
  {
    id: 'xconnectId',
    header: 'Xconnect ID',
    sortField: 'xconnectId',
    breakpoint: 'desktop',
    cell: ({ row }) => row.original.xconnectId || <EmptyCell />,
  },
];

export const Route = createFileRoute('/_app/circuits/circuit-terminations/')({
  component: CircuitTerminationsPage,
});

function CircuitTerminationsPage() {
  useDocumentTitle('Circuit Terminations');
  const zone = useZoneFilter();
  const provider = useProviderFilter();
  const providerNetwork = useProviderNetworkFilter();
  const filterFields = useMemo(
    () => [
      textFilter('circuit', 'Circuit'),
      enumFilter('side', 'Side', CircuitTerminationSideSchema.options),
      zone,
      provider,
      providerNetwork,
    ],
    [zone, provider, providerNetwork],
  );
  const table = useServerTable<CircuitTerminationWithCircuit>({
    name: 'circuit-terminations',
    columns,
    filterFields,
  });

  const { data, isPending, isLoading, isFetching } = tsr.listCircuitTerminations.useQuery({
    queryKey: ['circuit-terminations', table.query],
    queryData: { query: table.query },
    placeholderData: keepPreviousData,
  });
  const rows = data?.status === 200 ? data.body.data : [];
  const meta = data?.status === 200 ? data.body.meta : undefined;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Circuit Terminations"
        description="The A and Z ends of every circuit. Add and edit them on their circuit."
      >
        <ListingTabs tabs={CIRCUIT_GROUP_TABS} />
      </PageHeader>
      <Card>
        <CardContent>
          <ServerDataTable
            table={table}
            data={rows}
            meta={meta}
            isPending={isPending}
            isFetching={isFetching && !isLoading}
            searchPlaceholder="Search by Xconnect ID or description..."
            searchLabel="Search circuit terminations"
            searchableFields={['Xconnect ID', 'Description']}
            emptyMessage="No circuit terminations found"
            onRowClick={(row) => table.openPanel(row.id)}
          />
        </CardContent>
      </Card>
      <EntityPanel
        kind="circuitTermination"
        id={table.panelId}
        onClose={table.closePanel}
        onStep={(delta) => table.stepPanel(rows, delta)}
      />
    </div>
  );
}
