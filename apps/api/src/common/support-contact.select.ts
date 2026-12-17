import type { SupportContact } from '@repo/api-client';
import { z } from 'zod';

export const ContactRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  title: z.string().nullable(),
  email: z.string(),
  phone: z.string().nullable(),
  tags: z.array(z.object({ label: z.string() })),
});
export type ContactRow = z.infer<typeof ContactRowSchema>;

export function toSupportContact(row: ContactRow): SupportContact {
  return {
    id: row.id,
    name: row.name,
    title: row.title,
    email: row.email,
    phone: row.phone,
    roles: row.tags.map((tag) => tag.label),
  };
}
