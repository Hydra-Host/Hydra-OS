import { FILTER_OPTION_QUERY, useCatalogFilter, type CatalogFilterOptions } from '@repo/domain-ui/filter-fields';
import type { FilterFieldConfig } from '@repo/ui/hooks/use-filters';
import { useMemo } from 'react';
import { tsr } from '~/lib/api';

const catalogQuery = ({ enabled = true }: CatalogFilterOptions) => ({ queryData: FILTER_OPTION_QUERY, enabled });

/** The active org's zone catalog behind the zone pill and the global zone picker. */
export function useZoneCatalog(options: CatalogFilterOptions = {}) {
  return tsr.getZones.useQuery({ queryKey: ['zones', 'filter-options'], ...catalogQuery(options) });
}

export function useZoneFilter(options: CatalogFilterOptions = {}): FilterFieldConfig {
  const { data } = useZoneCatalog(options);
  return useCatalogFilter('zone', 'Zone', data);
}

/** The filter fields of a list whose only pill is the zone. */
export function useZoneFilterFields(): FilterFieldConfig[] {
  const zone = useZoneFilter();
  return useMemo(() => [zone], [zone]);
}

export function useRackFilter(options: CatalogFilterOptions = {}): FilterFieldConfig {
  const { data } = tsr.listDcimRacks.useQuery({ queryKey: ['dcim-racks', 'filter-options'], ...catalogQuery(options) });
  return useCatalogFilter('rack', 'Rack', data);
}

export function useVrfFilter(options: CatalogFilterOptions = {}): FilterFieldConfig {
  const { data } = tsr.listVrfs.useQuery({ queryKey: ['vrfs', 'filter-options'], ...catalogQuery(options) });
  return useCatalogFilter('vrf', 'VRF', data);
}

export function useIpamRoleFilter(label = 'Role', options: CatalogFilterOptions = {}): FilterFieldConfig {
  const { data } = tsr.listIpamRoles.useQuery({ queryKey: ['ipam-roles', 'filter-options'], ...catalogQuery(options) });
  return useCatalogFilter('role', label, data);
}

export function useVlanGroupFilter(options: CatalogFilterOptions = {}): FilterFieldConfig {
  const { data } = tsr.listVlanGroups.useQuery({
    queryKey: ['vlan-groups', 'filter-options'],
    ...catalogQuery(options),
  });
  return useCatalogFilter('vlanGroup', 'Group', data);
}

export function useProviderFilter(options: CatalogFilterOptions = {}): FilterFieldConfig {
  const { data } = tsr.listProviders.useQuery({ queryKey: ['providers', 'filter-options'], ...catalogQuery(options) });
  return useCatalogFilter('provider', 'Provider', data);
}

export function useCircuitTypeFilter(options: CatalogFilterOptions = {}): FilterFieldConfig {
  const { data } = tsr.listCircuitTypes.useQuery({
    queryKey: ['circuit-types', 'filter-options'],
    ...catalogQuery(options),
  });
  return useCatalogFilter('type', 'Type', data);
}

export function useProviderNetworkFilter(options: CatalogFilterOptions = {}): FilterFieldConfig {
  const { data } = tsr.listProviderNetworks.useQuery({
    queryKey: ['provider-networks', 'filter-options'],
    ...catalogQuery(options),
  });
  return useCatalogFilter('providerNetwork', 'Provider network', data);
}

export function usePeerGroupFilter(options: CatalogFilterOptions = {}): FilterFieldConfig {
  const { data } = tsr.listBgpPeerGroups.useQuery({
    queryKey: ['bgp-peer-groups', 'filter-options'],
    ...catalogQuery(options),
  });
  return useCatalogFilter('peerGroup', 'Peer group', data);
}

export function usePrefixListFilter(options: CatalogFilterOptions = {}): FilterFieldConfig {
  const { data } = tsr.listPrefixLists.useQuery({
    queryKey: ['prefix-lists', 'filter-options'],
    ...catalogQuery(options),
  });
  return useCatalogFilter('prefixList', 'Prefix list', data);
}
