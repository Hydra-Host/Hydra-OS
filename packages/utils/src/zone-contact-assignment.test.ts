import { describe, expect, it } from 'vitest';
import {
  resolveZoneContactAssignments,
  ZoneContactAssignmentError,
  type OrganizationContactSource,
} from './zone-contact-assignment';

const JO_ID = '3f1c0c2e-7b1a-4e0a-9c1d-2a3b4c5d6e7f';

const jo: OrganizationContactSource = {
  id: JO_ID,
  name: 'Jo',
  title: 'Ops',
  email: 'jo@acme.test',
  phone: '+12125551234',
};

describe('resolveZoneContactAssignments', () => {
  it('copies an organization contact and keeps the zone role from the request', () => {
    const result = resolveZoneContactAssignments(
      [{ existingContactId: JO_ID, contactType: 'Technical', isShippingContact: true }],
      [jo],
    );

    expect(result).toEqual([
      {
        name: 'Jo',
        title: 'Ops',
        email: 'jo@acme.test',
        phone: '+12125551234',
        contactType: 'Technical',
        isShippingContact: true,
      },
    ]);
  });

  it('uses a supplied title and phone when the directory contact has neither', () => {
    const result = resolveZoneContactAssignments(
      [
        {
          existingContactId: JO_ID,
          contactType: 'Main',
          isShippingContact: false,
          title: 'Site Manager',
          phone: '+15125550100',
        },
      ],
      [{ ...jo, title: null, phone: '  ' }],
    );

    expect(result).toEqual([
      {
        name: 'Jo',
        title: 'Site Manager',
        email: 'jo@acme.test',
        phone: '+15125550100',
        contactType: 'Main',
        isShippingContact: false,
      },
    ]);
  });

  it('leaves a typed contact unchanged', () => {
    const typed = {
      name: 'Ada',
      title: 'Net',
      email: 'ada@acme.test',
      phone: '+15125550123',
      contactType: 'Main',
      isShippingContact: true,
    };

    expect(resolveZoneContactAssignments([typed], [])).toEqual([typed]);
  });

  it('rejects a second assignment of the same contact', () => {
    const assignment = { existingContactId: JO_ID, contactType: 'Main', isShippingContact: false };
    expect(() => resolveZoneContactAssignments([assignment, assignment], [jo])).toThrow(
      new ZoneContactAssignmentError('Each organization contact can only be assigned once'),
    );
  });

  it('rejects a contact that is not in the organization directory', () => {
    expect(() =>
      resolveZoneContactAssignments([{ existingContactId: JO_ID, contactType: 'Main', isShippingContact: false }], []),
    ).toThrow(new ZoneContactAssignmentError('One or more contacts do not belong to this organization'));
  });

  it('rejects a directory contact that still has no phone', () => {
    expect(() =>
      resolveZoneContactAssignments(
        [{ existingContactId: JO_ID, contactType: 'Main', isShippingContact: false }],
        [{ ...jo, phone: null }],
      ),
    ).toThrow(new ZoneContactAssignmentError('Contact "Jo" needs a phone before it can be assigned to a zone'));
  });

  it('rejects a directory contact that has neither a title nor a phone', () => {
    expect(() =>
      resolveZoneContactAssignments(
        [{ existingContactId: JO_ID, contactType: 'Main', isShippingContact: false }],
        [{ ...jo, title: null, phone: null }],
      ),
    ).toThrow(
      new ZoneContactAssignmentError('Contact "Jo" needs a title and phone before it can be assigned to a zone'),
    );
  });

  it('rejects a directory contact that still has no title', () => {
    expect(() =>
      resolveZoneContactAssignments(
        [{ existingContactId: JO_ID, contactType: 'Main', isShippingContact: false }],
        [{ ...jo, title: null }],
      ),
    ).toThrow(new ZoneContactAssignmentError('Contact "Jo" needs a title before it can be assigned to a zone'));
  });

  it('uses a request-supplied title when the directory contact has none', () => {
    const result = resolveZoneContactAssignments(
      [{ existingContactId: JO_ID, contactType: 'Main', isShippingContact: false, title: ' Site Manager ' }],
      [{ ...jo, title: '  ' }],
    );

    expect(result[0]?.title).toBe('Site Manager');
  });
});
