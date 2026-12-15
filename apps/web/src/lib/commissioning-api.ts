import { useMemo } from 'react';

import type { CommissioningApi } from '@repo/domain-ui/commissioning/commissioning-api';
import { okBody } from '@repo/domain-ui/hooks/api-errors';

import { tsr } from '~/lib/api';

export function useHubCommissioningApi(): CommissioningApi {
  return useMemo(
    () => ({
      managementSubnets: async (zoneId) => okBody(await tsr.listZoneManagementSubnets.query({ params: { zoneId } })),
      addManagementSubnet: async (zoneId, prefix) => {
        const res = await tsr.createPrefix.mutate({ body: { prefix, role: 'MANAGEMENT', zoneId, status: 'ACTIVE' } });
        if (res.status !== 201) throw res;
        return { prefix: res.body.prefix };
      },
      scan: async (zoneId, body) => okBody(await tsr.scanZoneManagementSubnets.mutate({ params: { zoneId }, body })),
      pollScan: async (zoneId, sessionId) =>
        okBody(await tsr.pollCommissioningScan.query({ params: { zoneId, sessionId } })),
      enrich: async (zoneId, body) => okBody(await tsr.enrichCommissioningDevice.mutate({ params: { zoneId }, body })),
      cancelEnrichment: async (zoneId, planId) =>
        okBody(await tsr.cancelCommissioningEnrichment.mutate({ params: { zoneId, planId }, body: {} })),
      refreshEnrichment: async (zoneId, devices) =>
        okBody(await tsr.refreshCommissioningEnrichment.mutate({ params: { zoneId }, body: { devices } })),
      validate: async (zoneId, devices) =>
        okBody(await tsr.validateCommissioning.mutate({ params: { zoneId }, body: { devices } })),
      commission: async (zoneId, devices) =>
        okBody(await tsr.commissionDevices.mutate({ params: { zoneId }, body: { devices } })),
      progress: async (zoneId) => okBody(await tsr.getCommissioningProgress.query({ params: { zoneId } })),
      acknowledge: async (zoneId, deviceId) =>
        okBody(await tsr.acknowledgeCommissioning.mutate({ params: { zoneId, deviceId }, body: {} })),
      cancel: async (zoneId, deviceId) =>
        okBody(await tsr.cancelCommissioning.mutate({ params: { zoneId, deviceId }, body: {} })),
      retry: async (zoneId, deviceId, device) =>
        okBody(await tsr.retryCommissioning.mutate({ params: { zoneId, deviceId }, body: { device } })),
      retryStep: async (zoneId, deviceId) =>
        okBody(await tsr.retryCommissioningStep.mutate({ params: { zoneId, deviceId }, body: {} })),
      zoneLiveOs: async (zoneId) => okBody(await tsr.getZoneLiveOs.query({ params: { zoneId } })),
    }),
    [],
  );
}
