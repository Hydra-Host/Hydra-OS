import { Prisma } from '@repo/database';
import { describe, expect, it, vi } from 'vitest';
import { cableEndsLive, isRetryableCableWriteError, lockCableEnds } from '../cable-write';

const known = (code: string, meta?: Record<string, unknown>) =>
  new Prisma.PrismaClientKnownRequestError('failed', { code, clientVersion: 'test', meta });

const adapterError = (cause: Record<string, unknown>) =>
  Object.assign(new Error('adapter'), { name: 'DriverAdapterError', cause });

describe('isRetryableCableWriteError', () => {
  it.each([
    ['a transaction timeout (P2028)', known('P2028')],
    ['a write conflict (P2034)', known('P2034')],
    ['a deadlock in meta.code', known('P2010', { code: '40P01' })],
    ['a serialization failure in meta.code', known('P2010', { code: '40001' })],
    ['a lock timeout in meta.code', known('P2010', { code: '55P03' })],
    [
      'a raw-query deadlock in the adapter cause',
      known('P2010', { driverAdapterError: { cause: { originalCode: '40P01' } } }),
    ],
    [
      'a raw-query lock timeout in the adapter cause',
      known('P2010', { driverAdapterError: { cause: { code: '55P03' } } }),
    ],
    ['a bare adapter deadlock', adapterError({ kind: 'postgres', code: '40P01' })],
    ['a bare adapter write conflict', adapterError({ kind: 'TransactionWriteConflict' })],
  ])('lets the caller retry %s', (_name, error) => {
    expect(isRetryableCableWriteError(error)).toBe(true);
  });

  it.each([
    ['a unique violation (P2002)', known('P2002')],
    ['a plain Error', new Error('boom')],
    ['an adapter error that is not a conflict', adapterError({ kind: 'postgres', code: '23505' })],
  ])('does not offer a retry for %s', (_name, error) => {
    expect(isRetryableCableWriteError(error)).toBe(false);
  });
});

describe('lockCableEnds', () => {
  it('takes one lock per distinct end in sorted order, so crossed pairs cannot deadlock', async () => {
    const executeRaw = vi.fn().mockResolvedValue(0);
    await lockCableEnds({ $executeRaw: executeRaw } as never, [
      { terminationType: 'INTERFACE', terminationId: 'b' },
      { terminationType: 'INTERFACE', terminationId: 'a' },
      { terminationType: 'INTERFACE', terminationId: 'b' },
    ]);

    expect(executeRaw.mock.calls.map((call) => call[1])).toEqual([
      'cable_termination:INTERFACE:a',
      'cable_termination:INTERFACE:b',
    ]);
  });
});

describe('cableEndsLive', () => {
  it('counts a circuit side only while it is not soft deleted', async () => {
    const queryRaw = vi.fn().mockResolvedValue([{ count: 1 }]);

    await expect(
      cableEndsLive({ $queryRaw: queryRaw } as never, [{ terminationType: 'CIRCUIT_TERMINATION', terminationId: 'ct-1' }]),
    ).resolves.toBe(true);

    const [[, live]] = queryRaw.mock.calls;
    expect((live as Prisma.Sql).text).toContain('"deletedAt" IS NULL');
  });
});
