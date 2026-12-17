import { ActiveRecordRegistry } from '@repo/active-record';
import { z } from 'zod';

const CircuitGroupCountRowSchema = z.object({
  circuitTypeId: z.string(),
  _count: z.object({ _all: z.number() }),
});

/** Circuit count per circuit type id from the rows of a `circuit.groupBy` by circuitTypeId with `_count._all`. */
export function parseCircuitTypeGroupCounts(groups: unknown): Map<string, number> {
  return new Map(
    CircuitGroupCountRowSchema.array()
      .parse(groups)
      .map((row) => [row.circuitTypeId, row._count._all]),
  );
}

/** Circuits of every tenant per circuit type id, for operator callers; a type with none reads as 0. */
export async function circuitCountsByCircuitType(circuitTypeIds: string[]): Promise<(circuitTypeId: string) => number> {
  if (circuitTypeIds.length === 0) return () => 0;
  const groups = await ActiveRecordRegistry.client.circuit.groupBy({
    by: ['circuitTypeId'],
    where: { circuitTypeId: { in: circuitTypeIds } },
    _count: { _all: true },
  });
  const counts = parseCircuitTypeGroupCounts(groups);
  return (circuitTypeId) => counts.get(circuitTypeId) ?? 0;
}
