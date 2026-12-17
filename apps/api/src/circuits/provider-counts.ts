import { ActiveRecordRegistry } from '@repo/active-record';
import { providerNetworkCircuitCounts } from '@repo/database';
import { providerCircuitCounts, providerNetworkCounts } from '@repo/global-catalogs';
import { CircuitRecord } from './circuit/circuit.record';

/** Circuits visible to the caller's organization per provider id, and the networks of each provider. */
export async function providerCountsForCaller(providerIds: string[]) {
  const client = ActiveRecordRegistry.client;
  const [circuits, networks] = await Promise.all([
    providerCircuitCounts(client, providerIds, CircuitRecord.scopedWhere()),
    providerNetworkCounts(client, providerIds),
  ]);
  return { circuits, networks };
}

/** Distinct circuits visible to the caller's organization per provider network id. */
export function providerNetworkCircuitCountsForCaller(networkIds: string[]): Promise<Map<string, number>> {
  return providerNetworkCircuitCounts(ActiveRecordRegistry.client, networkIds, CircuitRecord.scopedWhere());
}
