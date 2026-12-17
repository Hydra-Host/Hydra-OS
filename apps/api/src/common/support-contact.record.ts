import { createActiveRecord } from '@repo/active-record';
import type { SupportContact } from '@repo/api-client';
import { z } from 'zod';
import { ContactRowSchema, toSupportContact } from './support-contact.select';

const SupportContactPersistenceSchema = z.object({ id: z.string(), deletedAt: z.date().nullable() });

type SupportContactParent = 'facilityId' | 'colocationId';

// Contacts of a global facility or colocation carry no tenant, so reads are explicitly unscoped.
export class SupportContactRecord extends createActiveRecord(SupportContactPersistenceSchema, 'contact', {
  softDeleteField: 'deletedAt',
}) {
  static async listFor(field: SupportContactParent, parentId: string): Promise<SupportContact[]> {
    const rows = await this._unscopedDelegate().findMany({
      where: { [field]: parentId },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        title: true,
        email: true,
        phone: true,
        tags: { where: { archivedAt: null }, select: { label: true } },
      },
    });
    return ContactRowSchema.array().parse(rows).map(toSupportContact);
  }
}
