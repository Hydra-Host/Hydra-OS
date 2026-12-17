import { ConflictException } from '@nestjs/common';
import { Prisma } from '@repo/database';
import { describe, expect, it } from 'vitest';

import { conflictOnUniqueViolation } from '../unique-conflict';

const prismaError = (code: string) =>
  new Prisma.PrismaClientKnownRequestError('failed', { code, clientVersion: 'test' });

describe('conflictOnUniqueViolation', () => {
  it('maps a P2002 to a ConflictException with the given message', async () => {
    const act = conflictOnUniqueViolation(() => Promise.reject(prismaError('P2002')), 'Name taken');

    await expect(act).rejects.toThrow(ConflictException);
    await expect(act).rejects.toThrow('Name taken');
  });

  it('rethrows another Prisma error unchanged', async () => {
    const error = prismaError('P2025');

    await expect(conflictOnUniqueViolation(() => Promise.reject(error), 'Name taken')).rejects.toBe(error);
  });

  it('rethrows a non-Prisma error unchanged', async () => {
    const error = new Error('boom');

    await expect(conflictOnUniqueViolation(() => Promise.reject(error), 'Name taken')).rejects.toBe(error);
  });

  it('returns the written value', async () => {
    await expect(conflictOnUniqueViolation(() => Promise.resolve(7), 'Name taken')).resolves.toBe(7);
  });
});
