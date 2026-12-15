import { DeviceStatusSchema, type DeviceCore } from '@repo/api-client';
import { DeviceStatusBadge } from '@repo/domain-ui/components/device-status-badge';
import { deviceModelHeight, deviceModelLabel, rackPlacementLabel } from '@repo/domain-ui/components/device-views';
import { ServerDataTable } from '@repo/domain-ui/components/server-data-table';
import { TagChips } from '@repo/domain-ui/components/tag-chips';
import { enumFilter, textFilter, yesNoFilter } from '@repo/domain-ui/filter-fields';
import { useServerTable, type ServerColumnDef } from '@repo/domain-ui/hooks/use-server-table';
import { Card, CardContent } from '@repo/ui/components/card';
import type { FilterFieldConfig } from '@repo/ui/hooks/use-filters';
import { formatShortDateTime } from '@repo/utils';
import { useMemo } from 'react';
import { EmptyCell } from '~/components/empty-cell';
import { EntityChip } from '~/components/entity-chip';
import { EntityPanel } from '~/components/entity-panel';
import { useRackFilter, useZoneFilter } from '~/components/filter-fields';
import { AddressChip, SummaryChip } from '~/components/summary-chips';
import { TableTagFilter, useTagIdParam } from '~/components/tag-filter';
import type { DeviceRoleConfig, RoleDevice } from './device-roles';

type CoreRow = Pick<DeviceCore, 'deviceModel' | 'zone' | 'rackAssignment' | 'tags'>;

/** Model, zone, rack and tags cells for any list whose rows carry the device core; `sortable` when the endpoint sorts by model and zone. */
export function deviceCoreColumns<D extends CoreRow>({ sortable = true, hidden = false } = {}) {
  const column = (def: ServerColumnDef<D>): ServerColumnDef<D> => ({
    ...def,
    sortField: sortable ? def.sortField : undefined,
    defaultHidden: hidden,
  });
  return {
    model: column({
      id: 'model',
      header: 'Model',
      sortField: 'model',
      size: 200,
      breakpoint: 'tablet',
      cell: ({ row }) => {
        const model = row.original.deviceModel;
        return model ? <EntityChip kind="deviceModel" id={model.id} label={deviceModelLabel(model)} /> : <EmptyCell />;
      },
    }),
    zone: column({
      id: 'zone',
      header: 'Zone',
      sortField: 'zone',
      size: 150,
      cell: ({ row }) => <SummaryChip kind="zone" summary={row.original.zone} />,
    }),
    rack: column({
      id: 'rack',
      header: 'Rack',
      size: 220,
      breakpoint: 'tablet',
      cell: ({ row }) => {
        const placement = row.original.rackAssignment;
        if (!placement) return <EmptyCell />;
        return (
          <span className="inline-flex items-center gap-1.5">
            <EntityChip kind="rack" id={placement.rack.id} label={placement.rack.name} />
            <span className="text-text-muted font-mono text-xs">{rackPlacementLabel(placement)}</span>
          </span>
        );
      },
    }),
    tags: column({
      id: 'tags',
      header: 'Tags',
      size: 160,
      breakpoint: 'desktop',
      cell: ({ row }) => <TagChips tags={row.original.tags} />,
    }),
  };
}

function deviceColumns<D extends RoleDevice>(config: DeviceRoleConfig<D>): ServerColumnDef<D>[] {
  const core = deviceCoreColumns<D>();
  return [
    {
      id: 'name',
      header: 'Name',
      sortField: 'name',
      size: 220,
      enableHiding: false,
      cell: ({ row }) => (
        <EntityChip kind={config.kind} id={row.original.deviceId} label={row.original.nickname || row.original.name} />
      ),
    },
    {
      id: 'status',
      header: 'Status',
      sortField: 'status',
      size: 110,
      cell: ({ row }) => <DeviceStatusBadge status={row.original.status} />,
    },
    config.roleColumn,
    core.model,
    core.zone,
    core.rack,
    {
      id: 'primaryIp4',
      header: 'Primary IPv4',
      size: 160,
      breakpoint: 'desktop',
      cell: ({ row }) => <AddressChip summary={row.original.primaryIp4} webUiUrl={config.webUiUrl?.(row.original)} />,
    },
    core.tags,
    {
      id: 'updatedAt',
      header: 'Updated',
      sortField: 'updatedAt',
      size: 140,
      breakpoint: 'desktop',
      cell: ({ row }) => formatShortDateTime(row.original.updatedAt),
    },
    {
      id: 'serial',
      header: 'Serial',
      size: 150,
      defaultHidden: true,
      cell: ({ row }) => row.original.serial || <EmptyCell />,
    },
    {
      id: 'assetTag',
      header: 'Asset tag',
      size: 120,
      defaultHidden: true,
      cell: ({ row }) => row.original.assetTag || <EmptyCell />,
    },
    {
      id: 'oobIp',
      header: 'OOB IP',
      size: 160,
      defaultHidden: true,
      cell: ({ row }) => <AddressChip summary={row.original.oobIp} />,
    },
    {
      id: 'primaryIp6',
      header: 'Primary IPv6',
      size: 200,
      defaultHidden: true,
      cell: ({ row }) => <AddressChip summary={row.original.primaryIp6} />,
    },
    {
      id: 'supplier',
      header: 'Supplier',
      size: 160,
      defaultHidden: true,
      cell: ({ row }) => <SummaryChip kind="organization" summary={row.original.supplier} />,
    },
    {
      id: 'height',
      header: 'Height',
      size: 80,
      defaultHidden: true,
      cell: ({ row }) => (row.original.deviceModel ? deviceModelHeight(row.original.deviceModel) : <EmptyCell />),
    },
    {
      id: 'description',
      header: 'Description',
      size: 240,
      defaultHidden: true,
      cell: ({ row }) => row.original.description || <EmptyCell />,
    },
  ];
}

const STATUS_FILTER = enumFilter('status', 'Status', DeviceStatusSchema.options);

/** Zone, Rack, Model, Manufacturer, Status and Unracked pills; pages with their own status pill pass `status: false`. */
export function useDeviceFilterFields(extra: FilterFieldConfig[], { status = true } = {}): FilterFieldConfig[] {
  const zone = useZoneFilter();
  const rack = useRackFilter();
  return useMemo(
    () => [
      zone,
      rack,
      textFilter('model', 'Model'),
      textFilter('manufacturer', 'Manufacturer'),
      ...(status ? [STATUS_FILTER] : []),
      yesNoFilter('unracked', 'Unracked'),
      ...extra,
    ],
    [zone, rack, extra, status],
  );
}

/** One table for every per-role device list; the role is fixed by the page, so there is no Role filter. */
export function DeviceListTable<D extends RoleDevice>({
  config,
  decommissioned = false,
}: {
  config: DeviceRoleConfig<D>;
  decommissioned?: boolean;
}) {
  const columns = useMemo(() => deviceColumns(config), [config]);
  const filterFields = useDeviceFilterFields(config.extraFilterFields);
  const table = useServerTable<D>({
    name: `dcim-${config.listKey}-${decommissioned ? 'decommissioned' : 'active'}`,
    columns,
    filterFields,
  });
  const tagId = useTagIdParam();
  const { rows, meta, isPending, isLoading, isFetching } = config.useList({
    ...table.query,
    tagId: tagId.length ? tagId : undefined,
    decommissioned: decommissioned || undefined,
  });
  const panelRows = rows.map((row) => ({ id: row.deviceId }));

  return (
    <>
      <Card>
        <CardContent>
          <ServerDataTable
            table={table}
            data={rows}
            meta={meta}
            isPending={isPending}
            isFetching={isFetching && !isLoading}
            searchPlaceholder="Search by name, serial, asset tag or description..."
            searchLabel={`Search ${config.plural.toLowerCase()}`}
            searchableFields={['Name', 'Nickname', 'Serial', 'Asset tag', 'Description']}
            emptyMessage={`No ${config.plural.toLowerCase()} found`}
            toolbar={<TableTagFilter objectType="DEVICE" updateSearch={table.updateSearch} />}
            onRowClick={(row) => table.openPanel(row.deviceId)}
          />
        </CardContent>
      </Card>
      <EntityPanel
        kind={config.kind}
        id={table.panelId}
        onClose={table.closePanel}
        onStep={(delta) => table.stepPanel(panelRows, delta)}
      />
    </>
  );
}
