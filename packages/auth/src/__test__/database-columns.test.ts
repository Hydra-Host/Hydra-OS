// Proves that the database has each column that Better Auth reads, since validateSchema is off.
// Organization and Invitation are left out: the routes of the organization plugin are disabled.
import { createPrismaClient, Prisma } from '@repo/database';
import type { BetterAuthOptions } from 'better-auth';
import { getAuthTables } from 'better-auth/db';
import { describe, expect, it } from 'vitest';

import { createAuthClient } from '../index';

const COLUMNS: Record<string, object> = {
  user: Prisma.UserScalarFieldEnum,
  session: Prisma.SessionScalarFieldEnum,
  account: Prisma.AccountScalarFieldEnum,
  verification: Prisma.VerificationScalarFieldEnum,
  member: Prisma.MemberScalarFieldEnum,
  apikey: Prisma.ApiKeyScalarFieldEnum,
  twoFactor: Prisma.TwoFactorScalarFieldEnum,
  ssoProvider: Prisma.SsoProviderScalarFieldEnum,
};

const options: BetterAuthOptions = createAuthClient({
  prismaClient: createPrismaClient({ connectionString: 'postgresql://test:test@127.0.0.1:5432/test' }),
}).options;
const tables = getAuthTables(options);

describe('database columns of better-auth', () => {
  it('knows each table that better-auth uses', () => {
    const known = [...Object.keys(COLUMNS), 'organization', 'invitation'];
    expect(Object.keys(tables).filter((table) => !known.includes(table))).toEqual([]);
  });

  it.each(Object.entries(COLUMNS))('has each %s column', (table, columns) => {
    const fields = Object.entries(tables[table]?.fields ?? {}).map(([name, field]) => field.fieldName ?? name);
    expect(fields.length).toBeGreaterThan(0);
    expect(fields.filter((field) => !(field in columns))).toEqual([]);
  });
});
