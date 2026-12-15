import type { OrganizationContactOption } from '@repo/api-client';
import { describe, expect, it } from 'vitest';
import { blankZoneCreateContact, toZoneCreateContactBody } from '../zone-create-contact-form';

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
