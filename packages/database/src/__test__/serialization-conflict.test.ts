import { describe, expect, it } from 'vitest';
import { isSerializationConflict, Prisma } from '../index.js';

// adapter-pg throws a COMMIT-time conflict as a bare DriverAdapterError whose `cause` carries the SQLSTATE.
const adapterError = (cause: Record<string, unknown>) =>
  Object.assign(new Error(String(cause.kind)), { name: 'DriverAdapterError', cause });

describe('isSerializationConflict', () => {
  it('recognises the bare DriverAdapterError a COMMIT-time 40001 raises', () => {
    expect(isSerializationConflict(adapterError({ kind: 'TransactionWriteConflict', originalCode: '40001' }))).toBe(
      true,
    );
  });

  it('recognises a bare DriverAdapterError by SQLSTATE alone', () => {
    expect(isSerializationConflict(adapterError({ kind: 'postgres', originalCode: '40P01' }))).toBe(true);
    expect(isSerializationConflict(adapterError({ kind: 'postgres', code: '40P01' }))).toBe(true);
  });

  it('ignores a bare DriverAdapterError for another failure', () => {
    expect(isSerializationConflict(adapterError({ kind: 'UniqueConstraintViolation', originalCode: '23505' }))).toBe(
      false,
    );
  });

  it('still recognises the wrapped shapes', () => {
    const wrapped = new Prisma.PrismaClientKnownRequestError('conflict', {
      code: 'P2010',
      clientVersion: 'test',
      meta: { driverAdapterError: { name: 'DriverAdapterError', cause: { originalCode: '40001' } } },
    });
    const p2034 = new Prisma.PrismaClientKnownRequestError('conflict', { code: 'P2034', clientVersion: 'test' });
    expect(isSerializationConflict(wrapped)).toBe(true);
    expect(isSerializationConflict(p2034)).toBe(true);
  });

  it('ignores unrelated errors', () => {
    expect(isSerializationConflict(new Error('boom'))).toBe(false);
    expect(isSerializationConflict(null)).toBe(false);
  });
});
