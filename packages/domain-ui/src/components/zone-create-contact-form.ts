import {
  E164PhoneSchema,
  ZoneContactInputSchema,
  ZoneContactTypeSchema,
  personNameViolationMessage,
  type CreateZoneContact,
  type OrganizationContactOption,
} from '@repo/api-client';
import { z } from 'zod';

export const zoneCreateContactFormSchema = z.object({
  source: z.enum(['new', 'existing']),
  existingContactId: z.string(),
  name: z.string(),
  title: z.string(),
  email: z.string(),
  phone: z.string(),
  contactType: ZoneContactTypeSchema,
  isShippingContact: z.boolean(),
});

export type ZoneCreateContactFormValue = z.infer<typeof zoneCreateContactFormSchema>;

export function blankZoneCreateContact(
  contactType: ZoneCreateContactFormValue['contactType'],
  isShippingContact: boolean,
): ZoneCreateContactFormValue {
  return {
    source: 'new',
    existingContactId: '',
    name: '',
    title: '',
    email: '',
    phone: '',
    contactType,
    isShippingContact,
  };
}

export function toZoneCreateContactBody(
  contact: ZoneCreateContactFormValue,
  options: readonly OrganizationContactOption[],
): CreateZoneContact {
  if (contact.source === 'new') {
    return {
      name: contact.name,
      title: contact.title,
      email: contact.email,
      phone: contact.phone,
      contactType: contact.contactType,
      isShippingContact: contact.isShippingContact,
    };
  }

  const selected = options.find((option) => option.id === contact.existingContactId);
  const title = selected && !selected.title?.trim() ? contact.title.trim() : undefined;
  const phone = selected && !selected.phone?.trim() ? contact.phone : undefined;
  return {
    existingContactId: contact.existingContactId,
    contactType: contact.contactType,
    isShippingContact: contact.isShippingContact,
    ...(title ? { title } : {}),
    ...(phone ? { phone } : {}),
  };
}

export function refineZoneCreateContacts(
  contacts: readonly ZoneCreateContactFormValue[],
  directory: { options: readonly OrganizationContactOption[]; ready: boolean },
  ctx: z.RefinementCtx,
) {
  const seen = new Set<string>();
  contacts.forEach((contact, index) => {
    if (contact.source === 'new') {
      const parsed = ZoneContactInputSchema.safeParse(contact);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          ctx.addIssue({ ...issue, path: ['contacts', index, ...issue.path] });
        }
      }
      return;
    }

    if (!z.string().uuid().safeParse(contact.existingContactId).success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Select a contact',
        path: ['contacts', index, 'existingContactId'],
      });
      return;
    }

    if (seen.has(contact.existingContactId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'This contact is already assigned',
        path: ['contacts', index, 'existingContactId'],
      });
    }
    seen.add(contact.existingContactId);

    const selected = directory.options.find((option) => option.id === contact.existingContactId);
    if (directory.ready && !selected) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Select a contact',
        path: ['contacts', index, 'existingContactId'],
      });
      return;
    }
    if (!selected) return;

    if (!selected.title?.trim()) {
      const title = contact.title.trim();
      const message = title === '' ? 'Title is required' : personNameViolationMessage('Title', title);
      if (message) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message, path: ['contacts', index, 'title'] });
      }
    }
    if (!selected.phone?.trim() && !E164PhoneSchema.safeParse(contact.phone).success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Phone must be in E.164 format (e.g., +12125551234)',
        path: ['contacts', index, 'phone'],
      });
    }
  });
}
