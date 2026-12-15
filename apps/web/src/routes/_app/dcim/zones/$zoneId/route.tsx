import { createFileRoute, Outlet, useLocation, useMatches } from '@tanstack/react-router';
import { Clock, Edit2Icon, Hotel, Plus } from 'lucide-react';
import { useEffect, useState } from 'react';

import type { Zone } from '@repo/api-client';

import { ResponsiveNavTabs } from '@repo/domain-ui/components/responsive-nav-tabs';
import { ZoneMapFact } from '@repo/domain-ui/components/zone-map-fact';
import { httpStatusOf, isNotFoundError } from '@repo/domain-ui/hooks/api-errors';
import { tabHref } from '@repo/domain-ui/hooks/server-tabs';
import { ButtonLink } from '@repo/ui/components/button-link';
import { Card, CardContent } from '@repo/ui/components/card';
import { HeaderFact, HeaderFactLink } from '@repo/ui/components/header-fact';
import { PageHeader } from '@repo/ui/components/page-header';
import { Skeleton } from '@repo/ui/components/skeleton';
import { TypewriterText } from '@repo/ui/components/typewriter-text';
import { useDocumentTitle } from '@repo/ui/hooks/use-document-title';
import { isRecord } from '@repo/utils';

import { EntityFact } from '~/components/entity-chip';
import { TagsEditor } from '~/components/tags-editor';
import { usePermissions } from '~/hooks/use-permissions';
import { tsr } from '~/lib/api';
import { resolveActiveDetailTab } from '~/plugin-host/entity-detail-tabs';
import { usePluginDetailTabs } from '~/plugin-host/use-plugin-detail-tabs';
import { ZONE_TABS } from './-zone-tabs';

export class ZoneLoadError extends Error {
  constructor(readonly status: number) {
    super(`Failed to load zone (status ${status})`);
    this.name = 'ZoneLoadError';
  }
}

// The loader and the layout query share the ['zone', zoneId] cache entry, so both use this retry policy.
// httpStatusOf reads the status off a ZoneLoadError and off a ts-rest thrown response alike.
export function shouldRetryZoneLoad(failureCount: number, error: unknown): boolean {
  const status = httpStatusOf(error);
  if (status !== undefined && status >= 400 && status < 500) return false;
  return failureCount < 3;
}

export const Route = createFileRoute('/_app/dcim/zones/$zoneId')({
  staticData: {
    breadcrumb: (data) => {
      const zone = data as Zone | undefined;
      return zone?.name ?? 'Zone';
    },
  },
  loader: async ({ context: { queryClient }, params }) => {
    const response = await queryClient.fetchQuery({
      queryKey: ['zone', params.zoneId],
      queryFn: async () => {
        const res = await tsr.getZoneById.query({ params: { zoneId: params.zoneId } });
        if (res.status !== 200) throw new ZoneLoadError(res.status);
        return res;
      },
      retry: shouldRetryZoneLoad,
      retryDelay: (attempt) => Math.min(500 * 2 ** attempt, 3000),
    });
    return response.body;
  },
  component: ZoneLayout,
});

function ZoneLayout() {
  const { zoneId } = Route.useParams();
  const hideHeader = useMatches().some((m) => m.staticData?.hideZoneHeader);

  const { data, isPending, error } = tsr.getZoneById.useQuery({
    queryKey: ['zone', zoneId],
    queryData: { params: { zoneId } },
    retry: shouldRetryZoneLoad,
  });
  const zone = data?.status === 200 ? data.body : undefined;

  useDocumentTitle(zone?.name ?? 'Zone');

  return (
    <div className="space-y-6">
      {hideHeader ? (
        <Outlet />
      ) : isPending ? (
        <>
          <div className="space-y-3">
            <Skeleton className="h-8 w-48" />
            <Skeleton className="h-4 w-96" />
          </div>
          <Skeleton className="h-64 w-full" />
        </>
      ) : !zone ? (
        <Card>
          <CardContent className="py-8 text-center">
            {isNotFoundError(error) ? (
              <p className="text-muted-foreground">Zone not found.</p>
            ) : (
              <p className="text-destructive">Failed to load this zone. Try refreshing the page.</p>
            )}
          </CardContent>
        </Card>
      ) : (
        <>
          <ZoneHeader zone={zone} />
          <Outlet />
        </>
      )}
    </div>
  );
}

function ZoneHeader({ zone }: { zone: Zone }) {
  const { can } = usePermissions();
  const addr = zone.primaryAddress;
  const pathname = useLocation({ select: (location) => location.pathname });
  const basePath = `/dcim/zones/${zone.id}`;
  const telemetry = tsr.getZoneTelemetrySettings.useQuery({
    queryKey: ['zone', zone.id, 'telemetry-settings'],
    queryData: { params: { zoneId: zone.id } },
  });
  // the hub telemetry routes 404 when an edition runs zone telemetry elsewhere
  const hubTelemetryOff = isRecord(telemetry.error) && telemetry.error.status === 404;
  const hostTabs = hubTelemetryOff ? ZONE_TABS.filter((tab) => tab.segment !== 'telemetry') : ZONE_TABS;
  const pluginTabs = usePluginDetailTabs('zone', zone.id);
  const tabs = [...hostTabs, ...pluginTabs];
  const active = resolveActiveDetailTab(pathname, basePath, hostTabs, pluginTabs);

  return (
    <PageHeader
      variant="detail"
      title={<TypewriterText text={zone.name} />}
      facts={
        <>
          <EntityFact label="Region" kind="region" target={zone.region} />
          <EntityFact label="Facility" kind="facility" target={zone.colocation?.facility ?? null} />
          <ColocationFact colocation={zone.colocation} />
          <EntityFact label="Organization" kind="organization" target={zone.organization} />
          <HeaderFact label="Site time" icon={Clock}>
            {addr?.timezone && <SiteTime timezone={addr.timezone} />}
          </HeaderFact>
          <ZoneMapFact address={addr} />
        </>
      }
      tags={<TagsEditor key={zone.id} objectType="ZONE" objectId={zone.id} />}
      actions={
        <>
          {can('device', 'create') && (
            <ButtonLink size="sm" to="/dcim/zones/$zoneId/commission" params={{ zoneId: zone.id }}>
              <Plus className="mr-2 h-4 w-4" />
              Commission Servers
            </ButtonLink>
          )}
          {can('zone', 'update') && (
            <ButtonLink variant="outline" size="sm" to="/dcim/zones/$zoneId/edit" params={{ zoneId: zone.id }}>
              <Edit2Icon className="mr-2 h-4 w-4" />
              Edit
            </ButtonLink>
          )}
        </>
      }
    >
      <ResponsiveNavTabs
        tabs={tabs.map((tab) => ({ name: tab.name, href: tabHref(basePath, tab) }))}
        activeValue={active ? tabHref(basePath, active) : ''}
      />
    </PageHeader>
  );
}

/** Colocation detail lives under its facility, so the box links only when the facility is known. */
function ColocationFact({ colocation }: { colocation: Zone['colocation'] }) {
  if (!colocation?.facility) {
    return (
      <HeaderFact label="Colocation" icon={Hotel}>
        {colocation?.name}
      </HeaderFact>
    );
  }
  return (
    <HeaderFactLink
      to="/dcim/facilities/$facilityId/colocations/$colocationId"
      params={{ facilityId: colocation.facility.id, colocationId: colocation.id }}
      label="Colocation"
      icon={Hotel}
    >
      {colocation.name}
    </HeaderFactLink>
  );
}

/** Local time at the zone's primary address, refreshed every minute. */
function SiteTime({ timezone }: { timezone: string }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const time = new Intl.DateTimeFormat(undefined, { timeZone: timezone, hour: '2-digit', minute: '2-digit' }).format(
    now,
  );
  return `${time} (${timezone})`;
}
