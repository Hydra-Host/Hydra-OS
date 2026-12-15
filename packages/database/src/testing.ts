import { Prisma } from './index.js';

/** The P2002 adapter-pg raises for a raw-SQL unique index: the index is named only in the driver message, never in meta.target. */
export const uniqueViolationFromIndex = (indexName: string): Prisma.PrismaClientKnownRequestError =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: 'test',
    meta: {
      driverAdapterError: {
        name: 'DriverAdapterError',
        cause: {
          originalCode: '23505',
          originalMessage: `duplicate key value violates unique constraint "${indexName}"`,
          kind: 'UniqueConstraintViolation',
        },
      },
    },
  });
