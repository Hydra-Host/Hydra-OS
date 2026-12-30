import type { OrganizationContactOption } from '@repo/api-client';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { blankZoneCreateContact, refineZoneCreateContacts, toZoneCreateContactBody } from '../zone-create-contact-form';

const jo: OrganizationContactOption = {
  id: '3f1c0c2e-7b1a-4e0a-9c1d-2a3b4c5d6e7f',
  name: 'Jo',
  title: 'Ops',
  email: 'jo@acme.test',
  phone: '+12125551234',
};

describe('toZoneCreateContactBody', () => {
  it('sends a typed contact without the picker fields', () => {
    const contact = {
      ...blankZoneCreateContact('Main', true),
      name: 'Ada',
      title: 'Net',
      email: 'ada@acme.test',
      phone: '+15125550123',
    };

    expect(toZoneCreateContactBody(contact, [jo])).toEqual({
      name: 'Ada',
      title: 'Net',
      email: 'ada@acme.test',
      phone: '+15125550123',
      contactType: 'Main',
      isShippingContact: true,
    });
  });

  it('sends only the organization contact id when that contact is complete', () => {
    const contact = {
      ...blankZoneCreateContact('Technical', false),
      source: 'existing' as const,
      existingContactId: jo.id,
      title: 'Ignored',
      phone: '+15125550100',
    };

    expect(toZoneCreateContactBody(contact, [jo])).toEqual({
      existingContactId: jo.id,
      contactType: 'Technical',
      isShippingContact: false,
    });
  });

  it('sends a title and phone when the directory contact is missing them', () => {
    const contact = {
      ...blankZoneCreateContact('Main', true),
      source: 'existing' as const,
      existingContactId: jo.id,
      title: 'Site Manager',
      phone: '+15125550100',
    };

    expect(toZoneCreateContactBody(contact, [{ ...jo, title: null, phone: null }])).toEqual({
      existingContactId: jo.id,
      contactType: 'Main',
      isShippingContact: true,
      title: 'Site Manager',
      phone: '+15125550100',
    });
  });
});

describe('refineZoneCreateContacts person names', () => {
  const messagesFor = (contacts: ReturnType<typeof blankZoneCreateContact>[], options: OrganizationContactOption[]) => {
    const schema = z.object({ contacts: z.array(z.unknown()) }).superRefine((_value, ctx) => {
      refineZoneCreateContacts(contacts, { options, ready: true }, ctx);
    });
    const result = schema.safeParse({ contacts });
    return result.success ? [] : result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
  };

  it('refuses a refused character in a typed contact name', () => {
    const contact = {
      ...blankZoneCreateContact('Main', true),
      name: 'Ada\u202ELovelace',
      title: 'Net',
      email: 'ada@acme.test',
      phone: '+15125550123',
    };
    expect(messagesFor([contact], [])).toEqual([
      'contacts.0.name: Name contains characters that are not allowed: U+202E',
    ]);
  });

  it('refuses a refused character in the title override of a directory contact without a title', () => {
    const contact = {
      ...blankZoneCreateContact('Technical', false),
      source: 'existing' as const,
      existingContactId: jo.id,
      title: 'Lead\nEngineer',
      phone: '+15125550100',
    };
    expect(messagesFor([contact], [{ ...jo, title: null }])).toEqual([
      'contacts.0.title: Title contains characters that are not allowed: U+000A',
    ]);
  });

  it('ignores the override when the directory contact already has a title', () => {
    const contact = {
      ...blankZoneCreateContact('Technical', false),
      source: 'existing' as const,
      existingContactId: jo.id,
      title: 'Lead\nEngineer',
    };
    expect(messagesFor([contact], [jo])).toEqual([]);
  });
});
