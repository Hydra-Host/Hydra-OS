import { ActiveRecordRegistry } from '@repo/active-record';
import { providerNetworkCircuitCounts, type Prisma, type PrismaClient } from '@repo/database';
import { z } from 'zod';

const ProviderGroupCountRowSchema = z.object({
  providerId: z.string(),
  _count: z.object({ _all: z.number() }),
});

/** Count per provider id from the rows of a `groupBy` by providerId with `_count._all`. */
function parseProviderGroupCounts(groups: unknown): Map<string, number> {
  return new Map(
    ProviderGroupCountRowSchema.array()
      .parse(groups)
      .map((row) => [row.providerId, row._count._all]),
  );
}

/** Circuits per provider id; `circuitWhere` narrows them to a tenant, and the default counts every tenant. */
export async function providerCircuitCounts(
  client: Pick<PrismaClient, 'circuit'>,
  providerIds: string[],
  circuitWhere: Prisma.CircuitWhereInput = {},
): Promise<Map<string, number>> {
  if (providerIds.length === 0) return new Map();
  const groups = await client.circuit.groupBy({
    by: ['providerId'],
    where: { providerId: { in: providerIds }, ...circuitWhere },
    _count: { _all: true },
  });
  return parseProviderGroupCounts(groups);
}

/** Provider networks per provider id. */
export async function providerNetworkCounts(
  client: Pick<PrismaClient, 'providerNetwork'>,
  providerIds: string[],
): Promise<Map<string, number>> {
  if (providerIds.length === 0) return new Map();
  const groups = await client.providerNetwork.groupBy({
    by: ['providerId'],
    where: { providerId: { in: providerIds } },
    _count: { _all: true },
  });
  return parseProviderGroupCounts(groups);
}

/** Circuits of every tenant and provider networks per provider id, for operator callers. */
export async function operatorProviderCounts(
  providerIds: string[],
): Promise<{ circuits: Map<string, number>; networks: Map<string, number> }> {
  const [circuits, networks] = await Promise.all([
    providerCircuitCounts(ActiveRecordRegistry.client, providerIds),
    providerNetworkCounts(ActiveRecordRegistry.client, providerIds),
  ]);
  return { circuits, networks };
}

/** Distinct circuits of every tenant per provider network id, for operator callers. */
export function operatorProviderNetworkCircuitCounts(networkIds: string[]): Promise<Map<string, number>> {
  return providerNetworkCircuitCounts(ActiveRecordRegistry.client, networkIds);
}
