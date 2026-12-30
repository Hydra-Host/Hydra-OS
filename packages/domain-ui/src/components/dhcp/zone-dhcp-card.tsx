import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Radio } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import type { UpdatePrefixDhcpConfig, ZoneDhcpPrefixSummary } from '@repo/api-client';
import { Badge } from '@repo/ui/components/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@repo/ui/components/card';
import { Skeleton } from '@repo/ui/components/skeleton';
import { Switch } from '@repo/ui/components/switch';
import { Tooltip, TooltipContent, TooltipTrigger } from '@repo/ui/components/tooltip';

import { isForbiddenError } from '../../hooks/api-errors';
import { QueryError } from '../query-error';
import { dhcpInvalidationKeys, dhcpKeys, useDhcpApi } from './dhcp-api';

export function ZoneDhcpCard({ zoneId, canEdit }: { zoneId: string; canEdit: boolean }) {
  const api = useDhcpApi();
  const {
    data: prefixes,
    error,
    isPending,
    isError,
  } = useQuery({
    queryKey: dhcpKeys.zonePrefixes(zoneId),
    queryFn: () => api.zonePrefixes(zoneId),
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Radio className="h-5 w-5" />
          DHCP
        </CardTitle>
        <CardDescription>
          Prefixes eligible for DHCP serving in this zone. Enable a prefix to start serving DHCP on it.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {isPending ? (
          <div className="space-y-2">
            {[1, 2].map((i) => (
              <Skeleton key={i} className="h-10 w-full" />
            ))}
          </div>
        ) : isForbiddenError(error) ? (
          <QueryError error={error} resource="DHCP prefixes for this zone" />
        ) : isError ? (
          <p className="text-destructive text-sm">Failed to load DHCP prefixes. Try refreshing the page.</p>
        ) : prefixes.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            No prefixes assigned to this zone. Assign a prefix via IPAM to enable DHCP.
          </p>
        ) : (
          <div className="divide-border-dim divide-y">
            {prefixes.map((prefix) => (
              <ZoneDhcpPrefixRow key={prefix.prefixId} prefix={prefix} zoneId={zoneId} canEdit={canEdit} />
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function ZoneDhcpPrefixRow({
  prefix,
  zoneId,
  canEdit,
}: {
  prefix: ZoneDhcpPrefixSummary;
  zoneId: string;
  canEdit: boolean;
}) {
  const api = useDhcpApi();
  const queryClient = useQueryClient();
  const isEnabled = prefix.dhcpMode === 'AUTHORITATIVE' || prefix.dhcpMode === 'PROXY';
  const href = api.hrefs.prefixDhcp(zoneId, prefix.prefixId);

  const updateMutation = useMutation({
    mutationFn: (body: UpdatePrefixDhcpConfig) => api.updatePrefixConfig(prefix.prefixId, body),
    meta: { silent: true },
  });
  // Covers the whole read-modify-write, including the initial GET — updateMutation.isPending only
  // covers the PUT, so without this a second click during the GET would fire a duplicate toggle.
  const [isToggling, setIsToggling] = useState(false);

  const handleToggle = async (checked: boolean) => {
    setIsToggling(true);
    try {
      const config = await api.prefixConfig(prefix.prefixId).catch(() => null);
      if (config === null) {
        toast.error('Failed to read DHCP config for this prefix.');
        return;
      }
      // Enable defaults to AUTHORITATIVE, but never clobber an existing PROXY config (a stale summary
      // can show the switch off while the stored mode is PROXY) — PROXY is only set/cleared in the detail view.
      const newMode = checked ? (config.dhcpMode === 'PROXY' ? 'PROXY' : 'AUTHORITATIVE') : 'OFF';
      await updateMutation.mutateAsync({
        dhcpMode: newMode,
        dhcpLeaseTtlSeconds: config.dhcpLeaseTtlSeconds,
        ipxeBuildTarget: config.ipxeBuildTarget,
        dhcpOptions: config.dhcpOptions,
        dhcpProxyAllowedMacs: config.dhcpProxyAllowedMacs,
        dhcpProxyPeerAuthoritative: config.dhcpProxyPeerAuthoritative,
        dhcpRelayAgentIp: config.dhcpRelayAgentIp,
      });
      await queryClient.invalidateQueries({ queryKey: dhcpKeys.zonePrefixes(zoneId) });
      // Also refresh the prefix's own DHCP config query so the detail page (if cached) doesn't show a
      // stale mode/switch after a toggle here.
      await queryClient.invalidateQueries({ queryKey: dhcpInvalidationKeys.prefixConfig(prefix.prefixId) });
      toast.success(`DHCP ${checked ? 'enabled' : 'disabled'} for ${prefix.cidr}`);
    } catch {
      toast.error('Failed to update DHCP mode.');
    } finally {
      setIsToggling(false);
    }
  };

  return (
    <div className="flex items-center justify-between py-3 first:pt-0 last:pb-0">
      <div className="flex items-center gap-3">
        {href === null ? (
          <span className="font-mono text-sm">{prefix.cidr}</span>
        ) : (
          <Link to={href} className="font-mono text-sm hover:underline">
            {prefix.cidr}
          </Link>
        )}
        {prefix.role && (
          <Badge variant="outline" className="text-xs">
            {prefix.role}
          </Badge>
        )}
        {prefix.dhcpMode && prefix.dhcpMode !== 'OFF' && (
          <Badge variant="secondary" className="text-xs">
            {prefix.dhcpMode}
          </Badge>
        )}
      </div>
      {prefix.dhcpEligible || isEnabled ? (
        // A stranded ON-but-ineligible prefix stays interactive so it can be turned OFF; once off it
        // drops to the disabled state below and can't be re-enabled while ineligible.
        <Switch
          checked={isEnabled}
          disabled={!canEdit || isToggling}
          onCheckedChange={(checked) => void handleToggle(checked)}
        />
      ) : (
        <Tooltip>
          <TooltipTrigger asChild>
            <span>
              <Switch checked={false} disabled />
            </span>
          </TooltipTrigger>
          <TooltipContent>DHCP needs a zoned, IPv4, non-NAT prefix</TooltipContent>
        </Tooltip>
      )}
    </div>
  );
}
