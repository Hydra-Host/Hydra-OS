import { Prisma } from '@repo/database';
import { describe, expect, it, vi } from 'vitest';
import { normalizeCidrText } from '../normalize-cidr';

// One source for the accepted-CIDR grammar: every host that accepts a CIDR delegates here.
const refusedCast = new Prisma.PrismaClientKnownRequestError('raw query failed', {
  code: 'P2010',
  clientVersion: 'test',
  meta: {
    driverAdapterError: {
      name: 'DriverAdapterError',
      cause: { originalCode: '22P02', originalMessage: 'invalid cidr value: "10.0.0.1/24"', kind: 'postgres' },
    },
  },
});

const sqlOf = (call: unknown[]) => (call[0] as readonly string[]).join('?') + JSON.stringify(call.slice(1));

function client(queryRaw: (...args: unknown[]) => Promise<unknown>) {
  return { $queryRaw: vi.fn(queryRaw), $transaction: vi.fn() } as never as Parameters<typeof normalizeCidrText>[0] & {
    $queryRaw: ReturnType<typeof vi.fn>;
  };
}

function passTransactionClient(tx: Prisma.TransactionClient) {
  // @ts-expect-error a refused cast would abort the caller's transaction, so no transaction client
  return normalizeCidrText(tx, '10.0.0.1/24');
}

describe('normalizeCidrText', () => {
  it('takes no transaction client', () => {
    expect(passTransactionClient).toBeTypeOf('function');
  });

  it('returns the plain ::cidr result without trying the ::inet fallback (keeps classful shorthand)', async () => {
    const c = client(async () => [{ normalized: '172.20.5.0/24' }]);
    await expect(normalizeCidrText(c, '172.20.5')).resolves.toBe('172.20.5.0/24');
    expect(c.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('clears host bits through the ::inet::cidr fallback when ::cidr refuses them', async () => {
    const c = client(async (...args: unknown[]) => {
      if (sqlOf(args).includes('::inet::cidr')) return [{ normalized: '10.0.0.0/24' }];
      throw refusedCast;
    });
    await expect(normalizeCidrText(c, '10.0.0.1/24')).resolves.toBe('10.0.0.0/24');
    expect(c.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it('returns null when Postgres refuses both casts', async () => {
    const c = client(async () => {
      throw refusedCast;
    });
    await expect(normalizeCidrText(c, 'not-a-cidr')).resolves.toBeNull();
  });

  it('rethrows anything but a refused cast, so an outage is never reported as bad input', async () => {
    const outage = new Error('connect ECONNREFUSED');
    const c = client(async () => {
      throw outage;
    });
    await expect(normalizeCidrText(c, '10.0.0.0/24')).rejects.toBe(outage);
  });
});
