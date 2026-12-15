import { useMemo, type ReactNode } from 'react';

import { DnsApiProvider, type DnsApi } from '@repo/domain-ui/dns/dns-api';
import { bodyFor, okBody } from '@repo/domain-ui/hooks/api-errors';

import { tsr } from '~/lib/api';

export function useHubDnsApi(): DnsApi {
  return useMemo(
    () => ({
      config: async (zoneId) => okBody(await tsr.getZoneDnsConfig.query({ params: { zoneId } })),
      updateConfig: async (zoneId, body) => okBody(await tsr.updateZoneDnsConfig.mutate({ params: { zoneId }, body })),
      domains: async (zoneId) => okBody(await tsr.listDnsDomains.query({ params: { zoneId } })),
      createDomain: async (zoneId, body) =>
        bodyFor(await tsr.createDnsDomain.mutate({ params: { zoneId }, body }), 201),
      updateDomain: async (zoneId, domainId, body) =>
        okBody(await tsr.updateDnsDomain.mutate({ params: { zoneId, domainId }, body })),
      deleteDomain: async (zoneId, domainId) =>
        bodyFor(await tsr.deleteDnsDomain.mutate({ params: { zoneId, domainId } }), 204),
      records: async (zoneId, domainId) =>
        okBody(await tsr.listDnsRecords.query({ params: { zoneId, domainId }, query: {} })),
      createRecord: async (zoneId, domainId, body) =>
        bodyFor(await tsr.createDnsRecord.mutate({ params: { zoneId, domainId }, body }), 201),
      updateRecord: async (zoneId, domainId, recordId, body) =>
        okBody(await tsr.updateDnsRecord.mutate({ params: { zoneId, domainId, recordId }, body })),
      deleteRecord: async (zoneId, domainId, recordId) =>
        bodyFor(await tsr.deleteDnsRecord.mutate({ params: { zoneId, domainId, recordId } }), 204),
      hrefs: { server: (deviceId) => `/dcim/servers/${deviceId}` },
    }),
    [],
  );
}

export function HubDnsProvider({ children }: { children: ReactNode }) {
  const api = useHubDnsApi();
  return <DnsApiProvider api={api}>{children}</DnsApiProvider>;
}
