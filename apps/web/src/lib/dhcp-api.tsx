import { useMemo, type ReactNode } from 'react';

import type { DhcpApi } from '@repo/domain-ui/dhcp/dhcp-api';
import { DhcpApiProvider } from '@repo/domain-ui/dhcp/dhcp-api';
import { okBody } from '@repo/domain-ui/hooks/api-errors';

import { tsr } from '~/lib/api';

export function useHubDhcpApi(): DhcpApi {
  return useMemo(
    () => ({
      prefix: async (id) => okBody(await tsr.getPrefix.query({ params: { id } })),
      zonePrefixes: async (zoneId) => okBody(await tsr.getZoneDhcpPrefixes.query({ params: { zoneId } })),
      prefixConfig: async (id) => okBody(await tsr.getPrefixDhcpConfig.query({ params: { id } })),
      updatePrefixConfig: async (id, body) => okBody(await tsr.updatePrefixDhcpConfig.mutate({ params: { id }, body })),
      serving: async (id) => okBody(await tsr.getPrefixDhcpServing.query({ params: { id } })),
      reservations: async (id) => okBody(await tsr.getPrefixDhcpReservations.query({ params: { id } })),
      leases: async (id) => okBody(await tsr.getPrefixDhcpLeases.query({ params: { id } })),
      ipRanges: async (prefixId) => okBody(await tsr.listIpRanges.query({ query: { prefixId, pageSize: 100 } })).data,
      serviceTuning: async (zoneId) => okBody(await tsr.getZoneServiceTuning.query({ params: { zoneId } })),
      updateServiceTuning: async (zoneId, body) =>
        okBody(await tsr.updateZoneServiceTuning.mutate({ params: { zoneId }, body })),
      hrefs: {
        zone: (zoneId) => `/dcim/zones/${zoneId}`,
        prefixDhcp: (zoneId, prefixId) => `/dcim/zones/${zoneId}/dhcp/${prefixId}`,
        prefixIpam: (prefixId) => `/ipam/prefixes/${prefixId}`,
        device: (deviceId) => `/dcim/servers/${deviceId}`,
        interface: (interfaceId) => `/dcim/interfaces/${interfaceId}`,
      },
    }),
    [],
  );
}

export function HubDhcpProvider({ children }: { children: ReactNode }) {
  const api = useHubDhcpApi();
  return <DhcpApiProvider api={api}>{children}</DhcpApiProvider>;
}
