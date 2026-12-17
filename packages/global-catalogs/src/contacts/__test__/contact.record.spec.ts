// Proves ContactRecord scopes every read and write to one live parent, and takes the parent's delete lock before a create.
import { NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { Prisma } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ContactFields } from '../contact-base';
import { ContactRecord, type ContactParent } from '../contact.record';

const facilityParent: ContactParent = { type: 'facility', facilityId: 'f-1' };
const colocationParent: ContactParent = { type: 'colocation', facilityId: 'f-1', colocationId: 'c-1' };

const fields: ContactFields = {
  name: 'Ada',
  email: 'ada@example.com',
  title: null,
  phone: null,
  notes: null,
  slackLink: null,
  ticketingPortalUrl: null,
  website: null,
};

const facilityRow = {
  id: 'f-1',
  name: 'Equinix',
  internalName: null,
  operator: null,
  website: null,
  notes: null,
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
  deletedAt: null,
};

const colocationRow = {
  id: 'c-1',
  name: 'Hall 1',
  internalName: null,
  notes: null,
  facilityId: 'f-1',
  facility: { id: 'f-1', name: 'Equinix' },
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
  deletedAt: null,
};

const tagRow = { id: 't-1', label: 'NOC', group: 'Site', archivedAt: null };

function contactRow(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    organizationId: null,
    manufacturerId: null,
    facilityId: 'f-1',
    colocationId: null,
    ...fields,
    tags: [tagRow],
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    deletedAt: null,
    ...overrides,
  };
}

describe('ContactRecord', () => {
  const contact = { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn() };
  const contactTag = { findMany: vi.fn() };
  const facility = { findUnique: vi.fn() };
  const colocation = { findFirst: vi.fn() };
  const tx = { contact, contactTag, facility, colocation, $executeRaw: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest({ contact, contactTag, facility, colocation }, null);
    vi.spyOn(ActiveRecordRegistry, 'transaction').mockImplementation((fn) => fn(tx as never));
    facility.findUnique.mockResolvedValue(facilityRow);
    colocation.findFirst.mockResolvedValue(colocationRow);
  });

  afterEach(() => vi.restoreAllMocks());

  describe('listForParent', () => {
    it('lists the live contacts of the facility with their tags, oldest first', async () => {
      contact.findMany.mockResolvedValue([contactRow('k-2'), contactRow('k-1')]);

      const page = await ContactRecord.listForParent(facilityParent, { page: 1 });

      expect(contact.findMany).toHaveBeenCalledWith({
        where: { facilityId: 'f-1', deletedAt: null },
        include: { tags: true },
        orderBy: { createdAt: 'asc' },
      });
      expect(page.data.map((record) => record.data.id)).toEqual(['k-1', 'k-2']);
      expect(page.data[0]?.data.tags).toEqual([tagRow]);
      expect(page.meta.totalItems).toBe(2);
    });

    it('searches name, email and phone in memory', async () => {
      contact.findMany.mockResolvedValue([
        contactRow('k-1', { name: 'Ada', email: 'ada@example.com', phone: null }),
        contactRow('k-2', { name: 'Hopper', email: 'grace@example.com', phone: null }),
        contactRow('k-3', { name: 'Bell', email: 'bell@example.com', phone: '+1 555 0100' }),
      ]);

      const byName = await ContactRecord.listForParent(facilityParent, { search: 'ada' });
      const byEmail = await ContactRecord.listForParent(facilityParent, { search: 'grace@example.com' });
      const byPhone = await ContactRecord.listForParent(facilityParent, { search: '555' });

      expect(byName.data.map((record) => record.data.id)).toEqual(['k-1']);
      expect(byEmail.data.map((record) => record.data.id)).toEqual(['k-2']);
      expect(byPhone.data.map((record) => record.data.id)).toEqual(['k-3']);
    });

    it('reads a colocation through its facility, and 404s through a sibling facility', async () => {
      contact.findMany.mockResolvedValue([]);

      await ContactRecord.listForParent(colocationParent, {});

      expect(colocation.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'c-1', facilityId: 'f-1', deletedAt: null } }),
      );
      expect(contact.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { colocationId: 'c-1', deletedAt: null } }),
      );

      colocation.findFirst.mockResolvedValue(null);
      await expect(ContactRecord.listForParent(colocationParent, {})).rejects.toThrow(NotFoundException);
    });

    it('404s before reading when the facility is gone', async () => {
      facility.findUnique.mockResolvedValue(null);

      await expect(ContactRecord.listForParent(facilityParent, {})).rejects.toThrow('Facility not found');
      expect(contact.findMany).not.toHaveBeenCalled();
    });
  });

  describe('createForParent', () => {
    it.each([
      ['facility', facilityParent, 'facility-colocations:f-1', { facility: { connect: { id: 'f-1' } } }],
      ['colocation', colocationParent, 'colocation-zones:c-1', { colocation: { connect: { id: 'c-1' } } }],
    ])('locks the %s, re-reads it, then inserts with its tags', async (_name, parent, lockKey, connect) => {
      contactTag.findMany.mockResolvedValue([{ id: 't-1', archivedAt: null }]);
      contact.create.mockResolvedValue(contactRow('k-1'));

      const created = await ContactRecord.createForParent(parent, fields, ['t-1', 't-1']);

      expect(tx.$executeRaw.mock.calls[0]?.[1]).toBe(lockKey);
      expect(contactTag.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['t-1'] } },
        select: { id: true, archivedAt: true },
      });
      expect(contact.create).toHaveBeenCalledWith({
        data: { ...connect, ...fields, tags: { connect: [{ id: 't-1' }] } },
        include: { tags: true },
      });
      expect(created.data.id).toBe('k-1');
    });

    it('does not insert when the parent was deleted under the lock', async () => {
      facility.findUnique.mockResolvedValue(null);

      await expect(ContactRecord.createForParent(facilityParent, fields, [])).rejects.toThrow('Facility not found');

      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
      expect(contact.create).not.toHaveBeenCalled();
    });

    it('does not insert when a tag is unknown', async () => {
      contactTag.findMany.mockResolvedValue([]);

      await expect(ContactRecord.createForParent(facilityParent, fields, ['t-9'])).rejects.toThrow(
        'One or more roles do not exist',
      );

      expect(contact.create).not.toHaveBeenCalled();
    });
  });

  describe('updateForParent', () => {
    it('replaces the fields and tags behind the id, parent and live predicate', async () => {
      contact.findFirst.mockResolvedValue(
        contactRow('k-1', { tags: [{ ...tagRow, id: 't-old', archivedAt: new Date() }] }),
      );
      contactTag.findMany.mockResolvedValue([{ id: 't-old', archivedAt: new Date() }]);
      contact.update.mockResolvedValue(contactRow('k-1', { name: 'Ada L' }));

      const updated = await ContactRecord.updateForParent(facilityParent, 'k-1', { ...fields, name: 'Ada L' }, [
        't-old',
      ]);

      expect(contact.findFirst).toHaveBeenCalledWith({
        where: { id: 'k-1', facilityId: 'f-1', deletedAt: null },
        include: { tags: true },
      });
      expect(contact.update).toHaveBeenCalledWith({
        where: { id: 'k-1', facilityId: 'f-1', deletedAt: null },
        data: { ...fields, name: 'Ada L', tags: { set: [{ id: 't-old' }] } },
        include: { tags: true },
      });
      expect(updated.data.name).toBe('Ada L');
    });

    it('404s for a contact of another parent or one already deleted', async () => {
      contact.findFirst.mockResolvedValue(null);

      await expect(ContactRecord.updateForParent(colocationParent, 'k-1', fields, [])).rejects.toThrow(
        new NotFoundException('Contact not found'),
      );
      expect(contact.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'k-1', colocationId: 'c-1', deletedAt: null } }),
      );
      expect(contact.update).not.toHaveBeenCalled();
    });

    it('turns a concurrent delete between the read and the write into a 404', async () => {
      contact.findFirst.mockResolvedValue(contactRow('k-1'));
      contact.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('gone', { code: 'P2025', clientVersion: 'test' }),
      );

      await expect(ContactRecord.updateForParent(facilityParent, 'k-1', fields, [])).rejects.toThrow(
        new NotFoundException('Contact not found'),
      );
    });

    it('rethrows any other write failure', async () => {
      const failure = new Error('connection lost');
      contact.findFirst.mockResolvedValue(contactRow('k-1'));
      contact.update.mockRejectedValue(failure);

      await expect(ContactRecord.updateForParent(facilityParent, 'k-1', fields, [])).rejects.toBe(failure);
    });
  });

  describe('deleteForParent', () => {
    it('soft deletes behind the id, parent and live predicate', async () => {
      contact.findFirst.mockResolvedValue(contactRow('k-1'));
      contact.update.mockResolvedValue(contactRow('k-1'));

      const deleted = await ContactRecord.deleteForParent(colocationParent, 'k-1');

      expect(contact.update).toHaveBeenCalledWith({
        where: { id: 'k-1', colocationId: 'c-1', deletedAt: null },
        data: { deletedAt: expect.any(Date) },
      });
      expect(deleted.data.name).toBe('Ada');
    });

    it('404s for a missing contact without writing', async () => {
      contact.findFirst.mockResolvedValue(null);

      await expect(ContactRecord.deleteForParent(facilityParent, 'k-1')).rejects.toThrow(
        new NotFoundException('Contact not found'),
      );
      expect(contact.update).not.toHaveBeenCalled();
    });

    it('turns a concurrent delete between the read and the write into a 404', async () => {
      contact.findFirst.mockResolvedValue(contactRow('k-1'));
      contact.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('gone', { code: 'P2025', clientVersion: 'test' }),
      );

      await expect(ContactRecord.deleteForParent(facilityParent, 'k-1')).rejects.toThrow(
        new NotFoundException('Contact not found'),
      );
    });
  });
});
