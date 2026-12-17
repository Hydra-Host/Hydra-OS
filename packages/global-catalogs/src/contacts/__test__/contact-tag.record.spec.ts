// Proves ContactTagRecord lists the picker in group and label order and only lets active, existing tags be newly assigned.
import { BadRequestException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ContactTagRecord } from '../contact-tag.record';

const tag = (id: string, archivedAt: Date | null = null) => ({
  id,
  label: `Role ${id}`,
  group: 'General',
  archivedAt,
  createdAt: new Date(),
  updatedAt: new Date(),
});

describe('ContactTagRecord', () => {
  const contactTag = { findMany: vi.fn() };
  const tx = { contactTag };

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest({ contactTag }, null);
  });

  it('lists only active tags unless archived ones are requested', async () => {
    contactTag.findMany.mockResolvedValue([tag('t-1')]);

    const tags = await ContactTagRecord.listForPicker(false);
    await ContactTagRecord.listForPicker(true);

    expect(tags.map((record) => record.data.id)).toEqual(['t-1']);
    expect(contactTag.findMany).toHaveBeenNthCalledWith(1, {
      where: { archivedAt: null },
      orderBy: [{ group: 'asc' }, { label: 'asc' }],
    });
    expect(contactTag.findMany).toHaveBeenNthCalledWith(2, {
      where: {},
      orderBy: [{ group: 'asc' }, { label: 'asc' }],
    });
  });

  it('skips the query when no tag is assigned', async () => {
    await ContactTagRecord.assertAssignable([], ['t-1'], tx as never);

    expect(contactTag.findMany).not.toHaveBeenCalled();
  });

  it('rejects an id that does not exist', async () => {
    contactTag.findMany.mockResolvedValue([tag('t-1')]);

    await expect(ContactTagRecord.assertAssignable(['t-1', 't-2'], [], tx as never)).rejects.toThrow(
      new BadRequestException('One or more roles do not exist'),
    );
  });

  it('rejects a newly assigned archived tag but keeps one the contact already holds', async () => {
    contactTag.findMany.mockResolvedValue([tag('t-1', new Date())]);

    await expect(ContactTagRecord.assertAssignable(['t-1'], [], tx as never)).rejects.toThrow(
      new BadRequestException('Cannot assign an archived role to a contact'),
    );
    await expect(ContactTagRecord.assertAssignable(['t-1'], ['t-1'], tx as never)).resolves.toBeUndefined();
  });
});
