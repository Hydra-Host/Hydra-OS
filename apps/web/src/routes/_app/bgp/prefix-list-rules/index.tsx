import { PrefixListRuleActionSchema, type PrefixListRuleWithList } from '@repo/api-client';
import { PrefixListRuleActionBadge } from '@repo/domain-ui/components/bgp-badges';
import { ListingTabs } from '@repo/domain-ui/components/listing-tabs';
import { ServerDataTable } from '@repo/domain-ui/components/server-data-table';
import { enumFilter } from '@repo/domain-ui/filter-fields';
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
import { usePrefixListFilter } from '~/components/filter-fields';
import { tsr } from '~/lib/api';
import { BGP_GROUP_TABS } from '~/lib/listing-tabs';

const columns: ServerColumnDef<PrefixListRuleWithList>[] = [
  {
    id: 'prefixList',
    header: 'Prefix list',
    sortField: 'prefixList',
    size: 240,
    enableHiding: false,
    cell: ({ row }) => (
      <EntityChip kind="prefixList" id={row.original.prefixList.id} label={row.original.prefixList.name} />
    ),
  },
  { id: 'sequence', accessorKey: 'sequence', header: 'Sequence', sortField: 'sequence', size: 110 },
  {
    id: 'action',
    header: 'Action',
    sortField: 'action',
    size: 110,
    cell: ({ row }) => <PrefixListRuleActionBadge action={row.original.action} />,
  },
  {
    id: 'prefix',
    header: 'Prefix',
    sortField: 'prefix',
    size: 200,
    cell: ({ row }) => row.original.prefix ?? 'any',
  },
  { id: 'ge', header: 'ge', size: 80, cell: ({ row }) => row.original.ge ?? <EmptyCell /> },
  { id: 'le', header: 'le', size: 80, cell: ({ row }) => row.original.le ?? <EmptyCell /> },
];

export const Route = createFileRoute('/_app/bgp/prefix-list-rules/')({
  component: PrefixListRulesPage,
});

function PrefixListRulesPage() {
  useDocumentTitle('Prefix List Rules');
  const prefixList = usePrefixListFilter();
  const filterFields = useMemo(
    () => [prefixList, enumFilter('action', 'Action', PrefixListRuleActionSchema.options)],
    [prefixList],
  );
  const table = useServerTable<PrefixListRuleWithList>({ name: 'prefix-list-rules', columns, filterFields });

  const { data, isPending, isLoading, isFetching } = tsr.listPrefixListRules.useQuery({
    queryKey: ['prefix-list-rules', table.query],
    queryData: { query: table.query },
    placeholderData: keepPreviousData,
    // Rules change on the prefix list pages, which do not invalidate this list.
    staleTime: 0,
  });
  const rows = data?.status === 200 ? data.body.data : [];
  const meta = data?.status === 200 ? data.body.meta : undefined;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Prefix List Rules"
        description="The permit and deny rules of every prefix list. Add and edit them on their prefix list."
      >
        <ListingTabs tabs={BGP_GROUP_TABS} />
      </PageHeader>
      <Card>
        <CardContent>
          <ServerDataTable
            table={table}
            data={rows}
            meta={meta}
            isPending={isPending}
            isFetching={isFetching && !isLoading}
            searchPlaceholder="Search by prefix..."
            searchLabel="Search prefix list rules"
            searchableFields={['Prefix']}
            emptyMessage="No prefix list rules found"
            onRowClick={(row) => table.openPanel(row.id)}
          />
        </CardContent>
      </Card>
      <EntityPanel
        kind="prefixListRule"
        id={table.panelId}
        onClose={table.closePanel}
        onStep={(delta) => table.stepPanel(rows, delta)}
      />
    </div>
  );
}
