import { ActiveRecordRegistry } from '@repo/active-record';
import { z } from 'zod';

import { LiveContactRecord } from '../contacts/live-contact.record';

const ColocationGroupCountRowSchema = z.object({
  facilityId: z.string().nullable(),
  _count: z.object({ _all: z.number() }),
});

export interface FacilityChildCounts {
  colocations: number;
  contacts: number;
}

/** Live colocations and contacts per facility id; a facility with neither reads as zeros. */
export async function facilityChildCounts(ids: string[]): Promise<(facilityId: string) => FacilityChildCounts> {
  if (ids.length === 0) return () => ({ colocations: 0, contacts: 0 });
  const [groups, contacts] = await Promise.all([
    ActiveRecordRegistry.client.colocation.groupBy({
      by: ['facilityId'],
      where: { facilityId: { in: ids }, deletedAt: null },
      _count: { _all: true },
    }),
    LiveContactRecord.countsFor('facilityId', ids),
  ]);
  const colocations = new Map<string, number>();
  for (const row of ColocationGroupCountRowSchema.array().parse(groups)) {
    if (row.facilityId) colocations.set(row.facilityId, row._count._all);
  }
  return (facilityId) => ({
    colocations: colocations.get(facilityId) ?? 0,
    contacts: contacts.get(facilityId) ?? 0,
  });
}
