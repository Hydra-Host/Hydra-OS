import { createActiveRecord } from '@repo/active-record';
import type { Prisma } from '@repo/database';
import { z } from 'zod';

const ContactPersistenceSchema = z.object({
  id: z.string(),
  deletedAt: z.date().nullable(),
});

export type ContactParentField = 'facilityId' | 'colocationId' | 'manufacturerId';

const ContactGroupCountRowSchema = z.object({
  facilityId: z.string().nullable().optional(),
  colocationId: z.string().nullable().optional(),
  manufacturerId: z.string().nullable().optional(),
  _count: z.object({ _all: z.number() }),
});

// Contacts hang off several parents and have no tenant of their own here: this record only counts, across tenants.
export class LiveContactRecord extends createActiveRecord(ContactPersistenceSchema, 'contact', {
  softDeleteField: 'deletedAt',
}) {
  static countFor(field: ContactParentField, parentId: string, tx?: Prisma.TransactionClient): Promise<number> {
    return this._unscopedDelegate(tx).count({ where: { [field]: parentId } });
  }

  static async countsFor(field: ContactParentField, parentIds: string[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (parentIds.length === 0) return counts;
    const rows = await this._unscopedDelegate().groupBy({
      by: [field],
      where: { [field]: { in: parentIds } },
      _count: { _all: true },
    });
    for (const row of ContactGroupCountRowSchema.array().parse(rows)) {
      const parentId = row[field];
      if (parentId) counts.set(parentId, row._count._all);
    }
    return counts;
  }
}
