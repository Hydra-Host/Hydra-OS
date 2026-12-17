import { BadRequestException } from '@nestjs/common';
import { createActiveRecord } from '@repo/active-record';
import type { Prisma } from '@repo/database';
import { z } from 'zod';

export const ContactTagSchema = z.object({
  id: z.string(),
  label: z.string(),
  group: z.string().nullable(),
  archivedAt: z.date().nullable(),
});
export type ContactTagRow = z.infer<typeof ContactTagSchema>;

// Role vocabulary shared by every contact parent; it has no tenant, so every read is explicitly unscoped.
export class ContactTagRecord extends createActiveRecord(ContactTagSchema, 'contactTag') {
  static async listForPicker(includeArchived: boolean): Promise<ContactTagRecord[]> {
    const rows = await this._unscopedDelegate().findMany({
      where: includeArchived ? {} : { archivedAt: null },
      orderBy: [{ group: 'asc' }, { label: 'asc' }],
    });
    return rows.map((row) => this.fromRow(row));
  }

  /** Every id must exist, and a tag may be newly assigned only while active; archived tags a contact already holds are kept. */
  static async assertAssignable(tagIds: string[], assignedTagIds: string[], tx: Prisma.TransactionClient) {
    if (tagIds.length === 0) return;
    const tags = await this._unscopedDelegate(tx).findMany({
      where: { id: { in: tagIds } },
      select: { id: true, archivedAt: true },
    });
    // 400 (not 404): settleIfGone treats 404 as a removed contact and would close the edit dialog.
    if (tags.length !== new Set(tagIds).size) {
      throw new BadRequestException('One or more roles do not exist');
    }
    const assigned = new Set(assignedTagIds);
    if (tags.some((tag) => tag.archivedAt !== null && !assigned.has(tag.id))) {
      throw new BadRequestException('Cannot assign an archived role to a contact');
    }
  }
}
