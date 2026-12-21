import type { CircuitTerminationWithCircuit } from '@repo/api-client';
import { circuitRateLabel } from '@repo/domain-ui/components/circuit-badges';
import { DetailSection, SummaryRow } from '@repo/ui/components/detail-section';
import { definePanel } from '@repo/ui/components/entity-panel';
import { formatShortDateTime } from '@repo/utils';
import { linkOptions } from '@tanstack/react-router';
import { Clock, Info } from 'lucide-react';

import { EntityChip, entityIcon } from '~/components/entity-chip';
import { CircuitChip, SummaryChip } from '~/components/summary-chips';
import { tsr } from '~/lib/api';

function useCircuitTermination(id: string) {
  const { data, isPending } = tsr.getCircuitTermination.useQuery({
    queryKey: ['circuit-termination', id],
    queryData: { params: { id } },
  });
  return { item: data?.status === 200 ? data.body : null, isPending };
}

export const circuitTerminationPanel = definePanel<CircuitTerminationWithCircuit>(entityIcon('circuitTermination'), {
  useItem: useCircuitTermination,
  title: (termination) => `${termination.circuit.cid} · ${termination.termSide} side`,
  sections: (termination) => (
    <>
      <DetailSection icon={Info} title="Termination">
        <SummaryRow label="Side">{termination.termSide}</SummaryRow>
        <SummaryRow label="Circuit">
          <CircuitChip summary={termination.circuit} />
        </SummaryRow>
        <SummaryRow label="Provider">
          <EntityChip kind="provider" id={termination.circuit.provider.id} label={termination.circuit.provider.name} />
        </SummaryRow>
        <SummaryRow label="Provider network">
          <SummaryChip kind="providerNetwork" summary={termination.providerNetwork} />
        </SummaryRow>
        <SummaryRow label="Zone">
          <SummaryChip kind="zone" summary={termination.zone} />
        </SummaryRow>
        <SummaryRow label="Port speed">{circuitRateLabel(termination.portSpeed)}</SummaryRow>
        <SummaryRow label="Upstream speed">{circuitRateLabel(termination.upstreamSpeed)}</SummaryRow>
        <SummaryRow label="Xconnect ID">{termination.xconnectId}</SummaryRow>
        <SummaryRow label="Description">{termination.description}</SummaryRow>
      </DetailSection>
      <DetailSection icon={Clock} title="Timestamps">
        <SummaryRow label="Created">{formatShortDateTime(termination.createdAt)}</SummaryRow>
        <SummaryRow label="Updated">{formatShortDateTime(termination.updatedAt)}</SummaryRow>
      </DetailSection>
    </>
  ),
  fullPage: (termination) =>
    linkOptions({ to: '/circuits/circuits/$circuitId', params: { circuitId: termination.circuitId } }),
});
