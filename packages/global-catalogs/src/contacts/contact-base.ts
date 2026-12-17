import { Prisma } from '@repo/database';
import { z } from 'zod';

import { ContactTagRecord, ContactTagSchema } from './contact-tag.record';

/** The contact row, its tags included; every contact record reads it whatever its parent types. */
export const ContactPersistenceSchema = z.object({
  id: z.string(),
  organizationId: z.string().nullable(),
  manufacturerId: z.string().nullable(),
  facilityId: z.string().nullable(),
  colocationId: z.string().nullable(),
  name: z.string(),
  title: z.string().nullable(),
  email: z.string(),
  phone: z.string().nullable(),
  notes: z.string().nullable(),
  slackLink: z.string().nullable(),
  ticketingPortalUrl: z.string().nullable(),
  website: z.string().nullable(),
  tags: z.array(ContactTagSchema),
  createdAt: z.date(),
  updatedAt: z.date(),
  deletedAt: z.date().nullable(),
});
export type ContactRow = z.infer<typeof ContactPersistenceSchema>;

export interface ContactFields {
  name: string;
  email: string;
  title: string | null;
  phone: string | null;
  notes: string | null;
  slackLink: string | null;
  ticketingPortalUrl: string | null;
  website: string | null;
}

export const contactTagsInclude = { tags: true };

/** P2025: the write's id, parent and live predicate matched no row, so the contact was deleted after its read. */
export function isMissingContactRow(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025';
}

async function assignableTagRefs(tagIds: string[], assignedTagIds: string[], tx: Prisma.TransactionClient) {
  const uniqueTagIds = [...new Set(tagIds)];
  await ContactTagRecord.assertAssignable(uniqueTagIds, assignedTagIds, tx);
  return uniqueTagIds.map((id) => ({ id }));
}

/** The tags of a new contact, checked in `tx` so a tag archived in between cannot be assigned. */
export async function contactTagsToConnect(tagIds: string[], tx: Prisma.TransactionClient) {
  return { connect: await assignableTagRefs(tagIds, [], tx) };
}

/** The replacement tags of an existing contact, checked in `tx`; archived tags it already holds stay assignable. */
export async function contactTagsToSet(tagIds: string[], assignedTagIds: string[], tx: Prisma.TransactionClient) {
  return { set: await assignableTagRefs(tagIds, assignedTagIds, tx) };
}
