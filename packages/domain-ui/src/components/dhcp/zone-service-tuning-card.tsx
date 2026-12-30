import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { SlidersHorizontal } from 'lucide-react';
import { useEffect, type ReactNode } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';

import type { ZoneServiceTuning } from '@repo/api-client';
import { Button } from '@repo/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@repo/ui/components/card';
import { Skeleton } from '@repo/ui/components/skeleton';
import { FormNumberInput } from '@repo/ui/form/form-number-input';

import { isForbiddenError } from '../../hooks/api-errors';
import { QueryError } from '../query-error';
import { dhcpKeys, useDhcpApi } from './dhcp-api';

const serviceTuningFormSchema = z.object({
  dhcpLeaderPollMs: z.coerce.number().int().min(1).max(300_000),
  dhcpPruneIntervalMs: z.coerce.number().int().min(1).max(3_600_000),
  dhcpDeclineBackoffSeconds: z.coerce.number().int().min(0).max(86_400),
  vrrpGarpCount: z.coerce.number().int().min(1).max(50),
});

type ServiceTuningFormData = z.infer<typeof serviceTuningFormSchema>;

const emptyDefaults: ServiceTuningFormData = {
  dhcpLeaderPollMs: 2000,
  dhcpPruneIntervalMs: 60000,
  dhcpDeclineBackoffSeconds: 600,
  vrrpGarpCount: 5,
};

// `children` render under the card only once tuning has loaded, so the page's sibling cards stay hidden while it loads or fails.
export function ZoneServiceTuningCard({
  zoneId,
  canEdit,
  children,
}: {
  zoneId: string;
  canEdit: boolean;
  children?: ReactNode;
}) {
  const api = useDhcpApi();
  const queryClient = useQueryClient();

  const {
    data: tuning,
    error,
    isPending,
    isError,
  } = useQuery({
    queryKey: dhcpKeys.serviceTuning(zoneId),
    queryFn: () => api.serviceTuning(zoneId),
  });

  const updateMutation = useMutation({
    mutationFn: (body: ZoneServiceTuning) => api.updateServiceTuning(zoneId, body),
    meta: { successMessage: 'Service tuning updated' },
  });

  const { control, handleSubmit, reset } = useForm<ServiceTuningFormData>({
    resolver: zodResolver(serviceTuningFormSchema),
    defaultValues: emptyDefaults,
  });

  useEffect(() => {
    if (tuning) {
      reset(tuning);
    }
  }, [tuning, reset]);

  if (isPending) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-64" />
      </div>
    );
  }

  if (isForbiddenError(error)) return <QueryError error={error} resource="service tuning for this zone" />;

  if (isError) {
    return (
      <Card>
        <CardContent className="py-8 text-center">
          <p className="text-destructive">Failed to load service tuning. Try refreshing the page.</p>
        </CardContent>
      </Card>
    );
  }

  const onSubmit = async (formData: ServiceTuningFormData) => {
    try {
      // Named fields: plugins-config compiles this file without strictNullChecks, where zod infers each form field optional.
      await updateMutation.mutateAsync({
        dhcpLeaderPollMs: formData.dhcpLeaderPollMs,
        dhcpPruneIntervalMs: formData.dhcpPruneIntervalMs,
        dhcpDeclineBackoffSeconds: formData.dhcpDeclineBackoffSeconds,
        vrrpGarpCount: formData.vrrpGarpCount,
      });
      await queryClient.invalidateQueries({ queryKey: dhcpKeys.serviceTuning(zoneId) });
    } catch {
      // Surfaced by the global mutation error toast (see main.tsx).
    }
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <SlidersHorizontal className="h-5 w-5" />
            Zone Controller Service Tuning
          </CardTitle>
          <CardDescription>
            Runtime tuning for the zone controller DHCP engine and VRRP failover in this zone. Changes are published to
            all zone controllers via config atoms.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit(onSubmit)} className="space-y-6">
            <div className="grid gap-4 sm:grid-cols-2">
              <FormNumberInput
                control={control}
                name="dhcpLeaderPollMs"
                label="DHCP leader poll (ms)"
                min={1}
                max={300_000}
                disabled={!canEdit}
                description="How often zone controllers check leader status and DHCP config atoms."
              />
              <FormNumberInput
                control={control}
                name="dhcpPruneIntervalMs"
                label="DHCP lease prune interval (ms)"
                min={1}
                max={3_600_000}
                disabled={!canEdit}
                description="How often expired DHCP leases are pruned."
              />
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <FormNumberInput
                control={control}
                name="dhcpDeclineBackoffSeconds"
                label="DHCP decline backoff (s)"
                min={0}
                max={86_400}
                disabled={!canEdit}
                description="Quarantine window for an address after a client DHCPDECLINE."
              />
              <FormNumberInput
                control={control}
                name="vrrpGarpCount"
                label="VRRP gratuitous ARP count"
                min={1}
                max={50}
                disabled={!canEdit}
                description="Gratuitous ARPs sent when the leader binds a virtual IP."
              />
            </div>

            {canEdit && (
              <div className="pt-2">
                <Button type="submit" disabled={updateMutation.isPending}>
                  {updateMutation.isPending ? 'Saving...' : 'Save Service Tuning'}
                </Button>
              </div>
            )}
          </form>
        </CardContent>
      </Card>
      {children}
    </div>
  );
}
