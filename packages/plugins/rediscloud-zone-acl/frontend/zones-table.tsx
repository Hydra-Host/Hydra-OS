import type { PluginActionGate } from '@hydrahost/plugin-sdk/react';
import { Badge, type BadgeProps } from '@repo/ui/components/badge';
import { Button } from '@repo/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@repo/ui/components/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@repo/ui/components/table';
import { FormSelect } from '@repo/ui/form/form-select';
import { formatShortDateTime } from '@repo/utils';
import { KeyRound, Play } from 'lucide-react';
import { useForm } from 'react-hook-form';

import type { ZoneAclLedgerState, ZoneRow } from '../schemas';

const FILTER_OPTIONS = [
  { label: 'All zones', value: 'all' },
  { label: 'Not provisioned', value: 'missing' },
  { label: 'Adopted, no stored credential', value: 'no-credential' },
  { label: 'Errors in last run', value: 'errors' },
] as const;

type ZoneFilter = (typeof FILTER_OPTIONS)[number]['value'];

const FILTER_PREDICATES: Record<ZoneFilter, (zone: ZoneRow) => boolean> = {
  all: () => true,
  missing: (zone) => zone.ledgerState !== 'active',
  'no-credential': (zone) => zone.ledgerState === 'active' && !zone.hasCredential,
  errors: (zone) => zone.lastError !== null,
};

interface LedgerBadge {
  variant: BadgeProps['variant'];
  label: string;
}

const LEDGER_BADGES: Record<ZoneAclLedgerState, LedgerBadge> = {
  active: { variant: 'success', label: 'active' },
  pending: { variant: 'warning', label: 'pending' },
  torn_down: { variant: 'outline', label: 'torn down' },
  failed: { variant: 'warning', label: 'failed' },
};

const MISSING_BADGE: LedgerBadge = { variant: 'outline', label: 'missing' };

function LedgerStateBadge({ state }: { state: ZoneAclLedgerState | null }) {
  const { variant, label } = state === null ? MISSING_BADGE : LEDGER_BADGES[state];
  return (
    <Badge variant={variant} size="sm">
      {label}
    </Badge>
  );
}

export function ZonesTable({
  zones,
  zonesPending,
  zonesError,
  busy,
  onProvision,
  onReveal,
  revealingZoneId,
  provisionGate,
  revealGate,
}: {
  zones: ZoneRow[];
  zonesPending: boolean;
  zonesError: string | null;
  busy: boolean;
  onProvision: (zone: ZoneRow) => void;
  onReveal: (zone: ZoneRow) => void;
  revealingZoneId: string | null;
  provisionGate: PluginActionGate;
  revealGate: PluginActionGate;
}) {
  const filterForm = useForm<{ filter: ZoneFilter }>({ defaultValues: { filter: 'all' } });
  const matchesFilter = FILTER_PREDICATES[filterForm.watch('filter')];
  const visibleZones = zones.filter(matchesFilter);
  const showActions = provisionGate.visible || revealGate.visible;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Zones</CardTitle>
        <CardDescription>
          Every live zone with its RedisCloud ACL ledger row. Provisioning a zone that already has an active ACL re-runs
          the credential delivery to its zone controller without rotating it.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="max-w-xs">
          <FormSelect control={filterForm.control} name="filter" label="Show" options={FILTER_OPTIONS} />
        </div>
        {zonesPending ? (
          <p className="text-muted-foreground text-sm">Loading zones…</p>
        ) : zonesError ? (
          <p className="text-destructive text-sm">{zonesError}</p>
        ) : visibleZones.length === 0 ? (
          <p className="text-muted-foreground text-sm">No zones match.</p>
        ) : (
          // Auto layout sizes each column to its content: eight equal fixed columns clip the zone name and the actions.
          <Table className="table-auto">
            <TableHeader>
              <TableRow>
                <TableHead>Zone</TableHead>
                <TableHead>Devices</TableHead>
                <TableHead>ACL</TableHead>
                <TableHead>Credential</TableHead>
                <TableHead>RedisCloud ids</TableHead>
                <TableHead>Updated</TableHead>
                <TableHead>Last error</TableHead>
                {showActions ? <TableHead /> : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {visibleZones.map((zone) => (
                <TableRow key={zone.zoneId}>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <span className="font-medium whitespace-normal">{zone.zoneName}</span>
                      {zone.uuidSuffix ? (
                        <Badge variant="outline" size="sm" className="font-mono">
                          {zone.uuidSuffix}
                        </Badge>
                      ) : null}
                    </div>
                    <div className="text-muted-foreground font-mono text-xs">{zone.zoneId}</div>
                  </TableCell>
                  <TableCell>{zone.deviceCount}</TableCell>
                  <TableCell>
                    <LedgerStateBadge state={zone.ledgerState} />
                  </TableCell>
                  <TableCell className="text-sm">
                    {zone.ledgerState !== 'active' ? '—' : zone.hasCredential ? 'stored' : 'adopted'}
                  </TableCell>
                  <TableCell className="font-mono text-xs whitespace-normal">
                    {zone.userId ? `u${zone.userId} r${zone.roleId} rule${zone.ruleId}` : '—'}
                  </TableCell>
                  <TableCell className="min-w-32 text-sm whitespace-normal 2xl:whitespace-nowrap">
                    {formatShortDateTime(zone.ledgerUpdatedAt)}
                  </TableCell>
                  <TableCell className="w-full max-w-0 text-sm" title={zone.lastError ?? undefined}>
                    {zone.lastError ?? '—'}
                  </TableCell>
                  {showActions ? (
                    <TableCell className="whitespace-normal">
                      <div className="flex flex-wrap justify-end gap-2 2xl:flex-nowrap">
                        {provisionGate.visible ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => onProvision(zone)}
                            disabled={provisionGate.disabled || busy}
                          >
                            <Play className="mr-2 h-4 w-4" />
                            Provision
                          </Button>
                        ) : null}
                        {zone.hasCredential && revealGate.visible ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => onReveal(zone)}
                            disabled={revealGate.disabled || revealingZoneId !== null}
                          >
                            <KeyRound className="mr-2 h-4 w-4" />
                            {revealingZoneId === zone.zoneId ? 'Loading…' : 'Credential'}
                          </Button>
                        ) : null}
                      </div>
                    </TableCell>
                  ) : null}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}
