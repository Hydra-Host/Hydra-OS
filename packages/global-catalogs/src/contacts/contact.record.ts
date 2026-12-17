import { NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry, createActiveRecord } from '@repo/active-record';
import type { Prisma } from '@repo/database';
import { paginateArray, type PaginatedResult, type PaginationQuery } from '@repo/database/pagination';

import { lockColocationZoneWrites, lockFacilityChildWrites } from '../advisory-locks';
import { ColocationRecord } from '../colocations/colocation.record';
import { FacilityRecord } from '../facilities/facility.record';
import {
  ContactPersistenceSchema,
  contactTagsInclude,
  contactTagsToConnect,
  contactTagsToSet,
  isMissingContactRow,
  type ContactFields,
} from './contact-base';
import { contactPaginationConfig } from './contact.pagination';

const NOT_FOUND_MESSAGE = 'Contact not found';

/** The live site that owns a contact; a colocation is addressed through its facility, so a sibling facility's URL cannot reach it. */
export type ContactParent =
  | { type: 'facility'; facilityId: string }
  | { type: 'colocation'; facilityId: string; colocationId: string };

function parentWhere(parent: ContactParent) {
  switch (parent.type) {
    case 'facility':
      return { facilityId: parent.facilityId };
    case 'colocation':
      return { colocationId: parent.colocationId };
    default: {
      const unreachable: never = parent;
      return unreachable;
    }
  }
}

// The DB's exactly-one-parent CHECK rejects anything that sets more than one of these.
function parentConnect(parent: ContactParent) {
  switch (parent.type) {
    case 'facility':
      return { facility: { connect: { id: parent.facilityId } } };
    case 'colocation':
      return { colocation: { connect: { id: parent.colocationId } } };
    default: {
      const unreachable: never = parent;
      return unreachable;
    }
  }
}

async function requireParent(parent: ContactParent, tx?: Prisma.TransactionClient): Promise<void> {
  switch (parent.type) {
    case 'facility':
      await FacilityRecord.findByIdOrThrow(parent.facilityId, tx);
      return;
    case 'colocation':
      await ColocationRecord.findInFacilityOrThrow(parent.facilityId, parent.colocationId, tx);
      return;
    default: {
      const unreachable: never = parent;
      return unreachable;
    }
  }
}

// The facility and colocation deletes count their live contacts under these same locks, so a create cannot slip in after the count.
function lockParent(tx: Prisma.TransactionClient, parent: ContactParent): Promise<void> {
  switch (parent.type) {
    case 'facility':
      return lockFacilityChildWrites(tx, parent.facilityId);
    case 'colocation':
      return lockColocationZoneWrites(tx, parent.colocationId);
    default: {
      const unreachable: never = parent;
      return unreachable;
    }
  }
}

// Contacts hang off several parents and carry no tenant: every read and write here is explicitly unscoped.
export class ContactRecord extends createActiveRecord(ContactPersistenceSchema, 'contact', {
  softDeleteField: 'deletedAt',
  include: contactTagsInclude,
}) {
  /** Pagination runs in memory over the parent's rows, which are loaded together with their tags. */
  static async listForParent(parent: ContactParent, query: PaginationQuery): Promise<PaginatedResult<ContactRecord>> {
    await requireParent(parent);
    const rows = await this._unscopedDelegate().findMany({
      where: parentWhere(parent),
      include: contactTagsInclude,
      orderBy: { createdAt: 'asc' },
    });
    const page = paginateArray(rows, query, contactPaginationConfig);
    return { ...page, data: page.data.map((row) => this.fromRow(row)) };
  }

  /** The parent is re-read under its delete lock, and the tags are checked in the same transaction as the insert. */
  static createForParent(parent: ContactParent, fields: ContactFields, tagIds: string[]): Promise<ContactRecord> {
    return ActiveRecordRegistry.transaction(async (tx) => {
      await lockParent(tx, parent);
      await requireParent(parent, tx);
      const tags = await contactTagsToConnect(tagIds, tx);
      const created = await this._unscopedDelegate(tx).create({
        data: { ...parentConnect(parent), ...fields, tags },
        include: contactTagsInclude,
      });
      return this.fromRow(created);
    });
  }

  /** The write repeats the id, parent and live predicate of the read, so a concurrent delete turns it into a 404. */
  static async updateForParent(
    parent: ContactParent,
    contactId: string,
    fields: ContactFields,
    tagIds: string[],
  ): Promise<ContactRecord> {
    await requireParent(parent);
    const existing = await this.findInParentOrThrow(parent, contactId);
    const assignedTagIds = existing.data.tags.map((tag) => tag.id);

    try {
      return await ActiveRecordRegistry.transaction(async (tx) => {
        const tags = await contactTagsToSet(tagIds, assignedTagIds, tx);
        const updated = await this._unscopedDelegate(tx).update({
          where: { id: contactId, ...parentWhere(parent), deletedAt: null },
          data: { ...fields, tags },
          include: contactTagsInclude,
        });
        return this.fromRow(updated);
      });
    } catch (error) {
      if (isMissingContactRow(error)) throw new NotFoundException(NOT_FOUND_MESSAGE);
      throw error;
    }
  }

  /** Soft delete; the write repeats the id, parent and live predicate of the read, so a concurrent delete turns it into a 404. */
  static async deleteForParent(parent: ContactParent, contactId: string): Promise<ContactRecord> {
    await requireParent(parent);
    const existing = await this.findInParentOrThrow(parent, contactId);
    try {
      await this._unscopedDelegate().update({
        where: { id: contactId, ...parentWhere(parent), deletedAt: null },
        data: { deletedAt: new Date() },
      });
    } catch (error) {
      if (isMissingContactRow(error)) throw new NotFoundException(NOT_FOUND_MESSAGE);
      throw error;
    }
    return existing;
  }

  private static async findInParentOrThrow(parent: ContactParent, contactId: string): Promise<ContactRecord> {
    const record = await this.findOneUnscoped({ where: { id: contactId, ...parentWhere(parent) } });
    if (!record) throw new NotFoundException(NOT_FOUND_MESSAGE);
    return record;
  }
}
