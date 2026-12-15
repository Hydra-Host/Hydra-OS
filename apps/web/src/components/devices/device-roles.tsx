import type {
  Cdu,
  CdusQuery,
  PatchPanel,
  PatchPanelsQuery,
  Pdu,
  PdusQuery,
  RackBrush,
  RackBrushesQuery,
  Router,
  RoutersQuery,
  Switch,
  SwitchesQuery,
} from '@repo/api-client';
import {
  CduFacts,
  PatchPanelFacts,
  patchPanelSummary,
  PduFacts,
  RackBrushFacts,
  RouterFacts,
  SWITCH_FABRIC_OPTIONS,
  SWITCH_ROLE_OPTIONS,
  SwitchFacts,
  switchRoleSummary,
} from '@repo/domain-ui/components/device-views';
import type { ServerTab } from '@repo/domain-ui/hooks/server-tabs';
import type { ServerColumnDef } from '@repo/domain-ui/hooks/use-server-table';
import type { FilterFieldConfig } from '@repo/ui/hooks/use-filters';
import { pduWebUiUrl } from '@repo/utils';
import { keepPreviousData, type QueryClient } from '@tanstack/react-query';
import { linkOptions, type LinkOptions } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { EmptyCell } from '~/components/empty-cell';
import type { EntityKind } from '~/components/entity-chip';
import { tsr } from '~/lib/api';
import { loadDetailItem } from '~/lib/load-detail';

export type RoleDevice = Switch | Router | Pdu | Cdu | PatchPanel | RackBrush;

/** The list query every role shares; each role's own query schema extends it. */
type RoleListQuery = SwitchesQuery & RoutersQuery & PdusQuery & CdusQuery & PatchPanelsQuery & RackBrushesQuery;

interface RoleList<D> {
  rows: D[];
  meta: { page: number; pageSize: number; totalItems: number; totalPages: number } | undefined;
  isPending: boolean;
  isLoading: boolean;
  isFetching: boolean;
}

export interface DeviceRoleConfig<D extends RoleDevice> {
  kind: Extract<EntityKind, 'switch' | 'router' | 'pdu' | 'cdu' | 'patchPanel' | 'rackBrush'>;
  /** No network stack: hides the Interfaces tab unless the device has some. */
  passive?: boolean;
  label: string;
  plural: string;
  description: string;
  /** Query-key root of the role's reads: `[itemKey, id]`, `[itemKey + 's-active', query]`. */
  itemKey: string;
  listKey: string;
  /** Role detail shown next to the role name: `leaf · east-west`, `border`, `24 outlets`. */
  roleSummary(device: D): string | null;
  roleColumn: ServerColumnDef<D>;
  extraFilterFields: FilterFieldConfig[];
  /** `SummaryRow`s of the role card on the Overview tab and in the side panel. */
  facts(device: D): ReactNode;
  /** The device's own web UI, linked from its primary IPv4 in place of the IP address page. */
  webUiUrl?(device: D): string | null;
  useList(query: RoleListQuery): RoleList<D>;
  useItem(deviceId: string): { item: D | null; isPending: boolean };
  load(queryClient: QueryClient, deviceId: string): Promise<D | null>;
  listPath: string;
  detail(deviceId: string): LinkOptions;
  edit(deviceId: string): LinkOptions;
  decommission(deviceId: string): LinkOptions;
  extraTabs?: readonly ServerTab[];
}

function listResult<D>(
  result: { isPending: boolean; isLoading: boolean; isFetching: boolean },
  body: { data: D[]; meta: RoleList<D>['meta'] } | undefined,
): RoleList<D> {
  return {
    rows: body?.data ?? [],
    meta: body?.meta,
    isPending: result.isPending,
    isLoading: result.isLoading,
    isFetching: result.isFetching,
  };
}

/** Refreshes the device and both of its role's lists after a write. */
export function invalidateRoleDevice(
  config: Pick<DeviceRoleConfig<RoleDevice>, 'itemKey' | 'listKey'>,
  queryClient: QueryClient,
  deviceId: string,
) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: [config.itemKey, deviceId] }),
    queryClient.invalidateQueries({ queryKey: [`${config.listKey}-active`] }),
    queryClient.invalidateQueries({ queryKey: [`${config.listKey}-decommissioned`] }),
  ]);
}

const listKey = (config: { listKey: string }, query: RoleListQuery) => [
  query.decommissioned ? `${config.listKey}-decommissioned` : `${config.listKey}-active`,
  query,
];

function textColumn<D extends RoleDevice>(header: string, value: (device: D) => string | null): ServerColumnDef<D> {
  return { id: 'roleDetail', header, size: 150, cell: ({ row }) => value(row.original) ?? <EmptyCell /> };
}

const SWITCH_KEYS = { itemKey: 'switch', listKey: 'switches' } as const;

export const SWITCH_ROLE: DeviceRoleConfig<Switch> = {
  kind: 'switch',
  label: 'Switch',
  plural: 'Switches',
  description: 'Leaf, spine and management switches across your zones.',
  ...SWITCH_KEYS,
  roleSummary: switchRoleSummary,
  roleColumn: textColumn<Switch>('Role · fabric', switchRoleSummary),
  extraFilterFields: [
    { field: 'fabric', label: 'Fabric', type: 'enum', options: SWITCH_FABRIC_OPTIONS.map((option) => option.value) },
    { field: 'switchRole', label: 'Switch role', type: 'enum', options: SWITCH_ROLE_OPTIONS.map((o) => o.value) },
  ],
  facts: (device) => <SwitchFacts {...device} />,
  extraTabs: [{ name: 'SNMP Credentials', segment: 'snmp-credentials' }],
  useList: (query) => {
    const result = tsr.listSwitches.useQuery({
      queryKey: listKey(SWITCH_KEYS, query),
      queryData: { query },
      placeholderData: keepPreviousData,
    });
    return listResult(result, result.data?.status === 200 ? result.data.body : undefined);
  },
  useItem: (deviceId) => {
    const { data, isPending } = tsr.getSwitchById.useQuery({
      queryKey: [SWITCH_KEYS.itemKey, deviceId],
      queryData: { params: { deviceId } },
    });
    return { item: data?.status === 200 ? data.body : null, isPending };
  },
  load: (queryClient, deviceId) =>
    loadDetailItem(queryClient, 'switch', {
      queryKey: [SWITCH_KEYS.itemKey, deviceId],
      queryFn: () => tsr.getSwitchById.query({ params: { deviceId } }),
    }),
  listPath: '/dcim/switches',
  detail: (deviceId) => linkOptions({ to: '/dcim/switches/$deviceId', params: { deviceId } }),
  edit: (deviceId) => linkOptions({ to: '/dcim/switches/$deviceId/edit', params: { deviceId } }),
  decommission: (deviceId) => linkOptions({ to: '/dcim/switches/$deviceId/decommission', params: { deviceId } }),
};

const ROUTER_KEYS = { itemKey: 'router', listKey: 'routers' } as const;

export const ROUTER_ROLE: DeviceRoleConfig<Router> = {
  kind: 'router',
  label: 'Router',
  plural: 'Routers',
  description: 'Edge, core and border routers across your zones.',
  ...ROUTER_KEYS,
  roleSummary: (device) => device.routerType,
  roleColumn: textColumn<Router>('Router type', (device) => device.routerType),
  extraFilterFields: [],
  facts: (device) => <RouterFacts {...device} />,
  useList: (query) => {
    const result = tsr.listRouters.useQuery({
      queryKey: listKey(ROUTER_KEYS, query),
      queryData: { query },
      placeholderData: keepPreviousData,
    });
    return listResult(result, result.data?.status === 200 ? result.data.body : undefined);
  },
  useItem: (deviceId) => {
    const { data, isPending } = tsr.getRouterById.useQuery({
      queryKey: [ROUTER_KEYS.itemKey, deviceId],
      queryData: { params: { deviceId } },
    });
    return { item: data?.status === 200 ? data.body : null, isPending };
  },
  load: (queryClient, deviceId) =>
    loadDetailItem(queryClient, 'router', {
      queryKey: [ROUTER_KEYS.itemKey, deviceId],
      queryFn: () => tsr.getRouterById.query({ params: { deviceId } }),
    }),
  listPath: '/dcim/routers',
  detail: (deviceId) => linkOptions({ to: '/dcim/routers/$deviceId', params: { deviceId } }),
  edit: (deviceId) => linkOptions({ to: '/dcim/routers/$deviceId/edit', params: { deviceId } }),
  decommission: (deviceId) => linkOptions({ to: '/dcim/routers/$deviceId/decommission', params: { deviceId } }),
};

const PDU_KEYS = { itemKey: 'pdu', listKey: 'pdus' } as const;
const outletSummary = (device: Pdu) => (device.outletCount === null ? null : `${device.outletCount} outlets`);

export const PDU_ROLE: DeviceRoleConfig<Pdu> = {
  kind: 'pdu',
  label: 'PDU',
  plural: 'PDUs',
  description: 'Power distribution units across your zones, most of them 0U in a rack.',
  ...PDU_KEYS,
  roleSummary: outletSummary,
  roleColumn: textColumn<Pdu>('Outlets', outletSummary),
  extraFilterFields: [],
  facts: (device) => <PduFacts {...device} />,
  webUiUrl: pduWebUiUrl,
  extraTabs: [{ name: 'SNMP Credentials', segment: 'snmp-credentials' }],
  useList: (query) => {
    const result = tsr.listPdus.useQuery({
      queryKey: listKey(PDU_KEYS, query),
      queryData: { query },
      placeholderData: keepPreviousData,
    });
    return listResult(result, result.data?.status === 200 ? result.data.body : undefined);
  },
  useItem: (deviceId) => {
    const { data, isPending } = tsr.getPduById.useQuery({
      queryKey: [PDU_KEYS.itemKey, deviceId],
      queryData: { params: { deviceId } },
    });
    return { item: data?.status === 200 ? data.body : null, isPending };
  },
  load: (queryClient, deviceId) =>
    loadDetailItem(queryClient, 'PDU', {
      queryKey: [PDU_KEYS.itemKey, deviceId],
      queryFn: () => tsr.getPduById.query({ params: { deviceId } }),
    }),
  listPath: '/dcim/pdus',
  detail: (deviceId) => linkOptions({ to: '/dcim/pdus/$deviceId', params: { deviceId } }),
  edit: (deviceId) => linkOptions({ to: '/dcim/pdus/$deviceId/edit', params: { deviceId } }),
  decommission: (deviceId) => linkOptions({ to: '/dcim/pdus/$deviceId/decommission', params: { deviceId } }),
};

const CDU_KEYS = { itemKey: 'cdu', listKey: 'cdus' } as const;

export const CDU_ROLE: DeviceRoleConfig<Cdu> = {
  kind: 'cdu',
  label: 'CDU',
  plural: 'CDUs',
  description: 'Coolant distribution units across your zones.',
  ...CDU_KEYS,
  roleSummary: (device) => device.coolantType,
  roleColumn: textColumn<Cdu>('Coolant', (device) => device.coolantType),
  extraFilterFields: [],
  facts: (device) => <CduFacts {...device} />,
  useList: (query) => {
    const result = tsr.listCdus.useQuery({
      queryKey: listKey(CDU_KEYS, query),
      queryData: { query },
      placeholderData: keepPreviousData,
    });
    return listResult(result, result.data?.status === 200 ? result.data.body : undefined);
  },
  useItem: (deviceId) => {
    const { data, isPending } = tsr.getCduById.useQuery({
      queryKey: [CDU_KEYS.itemKey, deviceId],
      queryData: { params: { deviceId } },
    });
    return { item: data?.status === 200 ? data.body : null, isPending };
  },
  load: (queryClient, deviceId) =>
    loadDetailItem(queryClient, 'CDU', {
      queryKey: [CDU_KEYS.itemKey, deviceId],
      queryFn: () => tsr.getCduById.query({ params: { deviceId } }),
    }),
  listPath: '/dcim/cdus',
  detail: (deviceId) => linkOptions({ to: '/dcim/cdus/$deviceId', params: { deviceId } }),
  edit: (deviceId) => linkOptions({ to: '/dcim/cdus/$deviceId/edit', params: { deviceId } }),
  decommission: (deviceId) => linkOptions({ to: '/dcim/cdus/$deviceId/decommission', params: { deviceId } }),
};

const PATCH_PANEL_KEYS = { itemKey: 'patchPanel', listKey: 'patchPanels' } as const;

export const PATCH_PANEL_ROLE: DeviceRoleConfig<PatchPanel> = {
  kind: 'patchPanel',
  passive: true,
  label: 'Patch Panel',
  plural: 'Patch Panels',
  description: 'Fiber and copper patch panels that carry cabling between racks.',
  ...PATCH_PANEL_KEYS,
  roleSummary: patchPanelSummary,
  roleColumn: textColumn<PatchPanel>('Type · ports', patchPanelSummary),
  extraFilterFields: [],
  facts: (device) => <PatchPanelFacts {...device} />,
  useList: (query) => {
    const result = tsr.listPatchPanels.useQuery({
      queryKey: listKey(PATCH_PANEL_KEYS, query),
      queryData: { query },
      placeholderData: keepPreviousData,
    });
    return listResult(result, result.data?.status === 200 ? result.data.body : undefined);
  },
  useItem: (deviceId) => {
    const { data, isPending } = tsr.getPatchPanelById.useQuery({
      queryKey: [PATCH_PANEL_KEYS.itemKey, deviceId],
      queryData: { params: { deviceId } },
    });
    return { item: data?.status === 200 ? data.body : null, isPending };
  },
  load: (queryClient, deviceId) =>
    loadDetailItem(queryClient, 'patch panel', {
      queryKey: [PATCH_PANEL_KEYS.itemKey, deviceId],
      queryFn: () => tsr.getPatchPanelById.query({ params: { deviceId } }),
    }),
  listPath: '/dcim/patch-panels',
  detail: (deviceId) => linkOptions({ to: '/dcim/patch-panels/$deviceId', params: { deviceId } }),
  edit: (deviceId) => linkOptions({ to: '/dcim/patch-panels/$deviceId/edit', params: { deviceId } }),
  decommission: (deviceId) => linkOptions({ to: '/dcim/patch-panels/$deviceId/decommission', params: { deviceId } }),
};

const RACK_BRUSH_KEYS = { itemKey: 'rackBrush', listKey: 'rackBrushes' } as const;

export const RACK_BRUSH_ROLE: DeviceRoleConfig<RackBrush> = {
  kind: 'rackBrush',
  passive: true,
  label: 'Rack Brush',
  plural: 'Rack Brushes',
  description: 'Brush panels that pass cables through a rack while blocking airflow.',
  ...RACK_BRUSH_KEYS,
  roleSummary: (device) => device.brushMaterial,
  roleColumn: textColumn<RackBrush>('Material', (device) => device.brushMaterial),
  extraFilterFields: [],
  facts: (device) => <RackBrushFacts {...device} />,
  useList: (query) => {
    const result = tsr.listRackBrushes.useQuery({
      queryKey: listKey(RACK_BRUSH_KEYS, query),
      queryData: { query },
      placeholderData: keepPreviousData,
    });
    return listResult(result, result.data?.status === 200 ? result.data.body : undefined);
  },
  useItem: (deviceId) => {
    const { data, isPending } = tsr.getRackBrushById.useQuery({
      queryKey: [RACK_BRUSH_KEYS.itemKey, deviceId],
      queryData: { params: { deviceId } },
    });
    return { item: data?.status === 200 ? data.body : null, isPending };
  },
  load: (queryClient, deviceId) =>
    loadDetailItem(queryClient, 'rack brush', {
      queryKey: [RACK_BRUSH_KEYS.itemKey, deviceId],
      queryFn: () => tsr.getRackBrushById.query({ params: { deviceId } }),
    }),
  listPath: '/dcim/rack-brushes',
  detail: (deviceId) => linkOptions({ to: '/dcim/rack-brushes/$deviceId', params: { deviceId } }),
  edit: (deviceId) => linkOptions({ to: '/dcim/rack-brushes/$deviceId/edit', params: { deviceId } }),
  decommission: (deviceId) => linkOptions({ to: '/dcim/rack-brushes/$deviceId/decommission', params: { deviceId } }),
};
