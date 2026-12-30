import { createPrismaClient } from '@repo/database';
import { encryptSsoClientSecret, type SsoProvisionUser } from '@repo/sso';
import { vi } from 'vitest';
import { createAuthClient, type CreateAuthClientOptions, type SecondaryStorage } from '../index';

export type Row = Record<string, unknown>;
export type Where = Record<string, unknown>;

export const PEPPER = 'test-pepper-test-pepper-test-pepper';
export const ORIGIN = 'http://localhost:3000';
export const PROVIDER_ID = 'org-acme';
export const TOKEN_ENDPOINT = 'https://idp.example.test/token';
export const USERINFO_ENDPOINT = 'https://idp.example.test/userinfo';

export const memoryStorage = (store: Map<string, string>): SecondaryStorage => ({
  get: async (key) => store.get(key) ?? null,
  set: async (key, value) => {
    store.set(key, value);
  },
  delete: async (key) => {
    store.delete(key);
  },
  getAndDelete: async (key) => {
    const value = store.get(key) ?? null;
    store.delete(key);
    return value;
  },
  increment: async (key) => {
    const next = Number(store.get(key) ?? 0) + 1;
    store.set(key, String(next));
    return next;
  },
});

const isPlainObject = (value: unknown): value is Where =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date);

const matchesField = (actual: unknown, expected: unknown): boolean => {
  if (!isPlainObject(expected)) return actual === expected;
  const { mode, ...ops } = expected;
  const fold = (value: unknown) => (mode === 'insensitive' && typeof value === 'string' ? value.toLowerCase() : value);
  return Object.entries(ops).every(([op, value]) => {
    if (op === 'equals') return fold(actual) === fold(value);
    if (op === 'not') return isPlainObject(value) ? !matchesField(actual, value) : fold(actual) !== fold(value);
    if (op === 'in') return Array.isArray(value) && value.includes(actual);
    if (op === 'gt') return actual instanceof Date && value instanceof Date && actual > value;
    if (op === 'lt') return actual instanceof Date && value instanceof Date && actual < value;
    if (op === 'gte') return actual instanceof Date && value instanceof Date && actual >= value;
    if (op === 'lte') return actual instanceof Date && value instanceof Date && actual <= value;
    throw new Error(`fake prisma: unsupported operator ${op}`);
  });
};

const matches = (row: Row, where: Where | undefined): boolean => {
  if (!where) return true;
  return Object.entries(where).every(([key, expected]) => {
    if (key === 'AND') return Array.isArray(expected) && expected.every((w) => matches(row, w));
    if (key === 'OR') return Array.isArray(expected) && expected.some((w) => matches(row, w));
    if (key.includes('_') && !(key in row) && isPlainObject(expected)) return matches(row, expected);
    return matchesField(row[key], expected);
  });
};

// `defaults` seeds fields a real column default would otherwise supply (e.g. `user.emailVerified`),
// so a caller that filters or asserts on them doesn't need every test to set them explicitly.
const fakeDelegate = (rows: Row[], defaults: Row = {}) => ({
  rows,
  findFirst: async ({ where }: { where?: Where } = {}) => rows.find((row) => matches(row, where)) ?? null,
  findUnique: async ({ where }: { where?: Where } = {}) => rows.find((row) => matches(row, where)) ?? null,
  findMany: async ({ where }: { where?: Where } = {}) => rows.filter((row) => matches(row, where)),
  count: async ({ where }: { where?: Where } = {}) => rows.filter((row) => matches(row, where)).length,
  create: async ({ data }: { data: Row }) => {
    const row = { id: crypto.randomUUID(), ...defaults, ...data };
    rows.push(row);
    return row;
  },
  update: async ({ where, data }: { where: Where; data: Row }) => {
    const row = rows.find((r) => matches(r, where));
    if (!row) throw new Error('fake prisma: update target missing');
    return Object.assign(row, data);
  },
  updateMany: async ({ where, data }: { where?: Where; data: Row }) => {
    const hit = rows.filter((row) => matches(row, where));
    hit.forEach((row) => Object.assign(row, data));
    return { count: hit.length };
  },
  delete: async ({ where }: { where: Where }) => {
    const index = rows.findIndex((row) => matches(row, where));
    return index === -1 ? null : rows.splice(index, 1)[0];
  },
  deleteMany: async ({ where }: { where?: Where } = {}) => {
    const keep = rows.filter((row) => !matches(row, where));
    const count = rows.length - keep.length;
    rows.splice(0, rows.length, ...keep);
    return { count };
  },
});

export type Tables = Record<string, Row[]>;

export const tableRows = (tables: Tables, name: string): Row[] => {
  const rows = tables[name];
  if (!rows) throw new Error(`fake prisma: table ${name} missing`);
  return rows;
};

type AllOperations = (params: { args: unknown; query: (args: unknown) => Promise<unknown> }) => Promise<unknown>;

export const buildDatabase = (tables: Tables, tableDefaults: Partial<Record<string, Row>> = {}) => {
  const prismaClient = createPrismaClient({ connectionString: 'postgresql://test:test@127.0.0.1:5432/test' });
  const delegates = Object.fromEntries(
    Object.entries(tables).map(([name, rows]) => [name, fakeDelegate(rows, tableDefaults[name])]),
  );
  for (const [name, delegate] of Object.entries(delegates)) {
    Object.defineProperty(prismaClient, name, { value: delegate });
  }
  // $extends would otherwise reach the real query engine; apply the ssoProvider hook to the fake delegate instead.
  Object.defineProperty(prismaClient, '$extends', {
    value: (extension: { query: { ssoProvider: { $allOperations: AllOperations } } }) => {
      const hook = extension.query.ssoProvider.$allOperations;
      const wrapped = new Proxy(delegates['ssoProvider'] ?? {}, {
        get: (target, method) => {
          const operation = Reflect.get(target, method);
          return (args: unknown) => hook({ args, query: (a) => operation(a) });
        },
      });
      return Object.create(prismaClient, { ssoProvider: { value: wrapped } });
    },
  });
  return prismaClient;
};

export const providerRow = (overrides: Row = {}): Row => ({
  id: 'provider-1',
  issuer: 'https://idp.example.test',
  domain: 'acme.test',
  oidcConfig: JSON.stringify({
    clientId: 'client-1',
    clientSecret: encryptSsoClientSecret(PEPPER, 'client-secret'),
    issuer: 'https://idp.example.test',
    skipDiscovery: true,
    discoveryEndpoint: 'https://idp.example.test/.well-known/openid-configuration',
    authorizationEndpoint: 'https://idp.example.test/authorize',
    tokenEndpoint: TOKEN_ENDPOINT,
    jwksEndpoint: 'https://idp.example.test/jwks',
    userInfoEndpoint: USERINFO_ENDPOINT,
    tokenEndpointAuthentication: 'client_secret_basic',
  }),
  samlConfig: null,
  providerId: PROVIDER_ID,
  userId: null,
  organizationId: 'org-1',
  enabled: true,
  required: false,
  exactDomain: false,
  createdAt: new Date(),
  updatedAt: new Date(),
  domainVerifiedAt: new Date(),
  ...overrides,
});

export const userRow = (id: string, email: string): Row => ({
  id,
  email,
  emailVerified: true,
  name: id,
  firstName: id,
  lastName: id,
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
});

export const credentialRow = (userId: string, password: string): Row => ({
  id: `cred-${userId}`,
  userId,
  providerId: 'credential',
  accountId: userId,
  password,
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
});

export const memberRow = (
  userId: string,
  organizationId: string,
  grants: { resource: string; action: string }[],
): Row => ({
  id: `member-${userId}`,
  userId,
  organizationId,
  deletedAt: null,
  assignedRole: { rolePermissions: grants.map((permission) => ({ permission })) },
});

export const stubIdp = (claims: Row) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === TOKEN_ENDPOINT) {
        return Response.json({ access_token: 'access-token', token_type: 'Bearer', expires_in: 3600 });
      }
      if (url === USERINFO_ENDPOINT) return Response.json(claims);
      throw new Error(`unexpected outbound request ${url}`);
    }),
  );
};

export const cookieHeader = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; ');

export interface SignInOptions {
  seed?: Partial<Tables>;
  body?: Row;
  providerId?: string;
  secondaryStorage?: SecondaryStorage;
  ssoProvisionUser?: SsoProvisionUser;
  authOptions?: Partial<CreateAuthClientOptions>;
}

export const attemptSsoSignIn = async (
  claims: Row,
  {
    seed = {},
    body,
    providerId = PROVIDER_ID,
    secondaryStorage,
    ssoProvisionUser,
    authOptions,
  }: SignInOptions = {},
) => {
  const tables: Tables = {
    user: [],
    account: [],
    session: [],
    verification: [],
    member: [],
    invitation: [],
    ssoProvider: [providerRow()],
    ...seed,
  };
  const auth = createAuthClient({
    prismaClient: buildDatabase(tables),
    ssoSecretPepper: PEPPER,
    relaxRateLimit: true,
    secondaryStorage,
    ssoProvisionUser,
    ...authOptions,
  });
  stubIdp(claims);

  const start = await auth.handler(
    new Request(`${ORIGIN}/api/v1/auth/sign-in/sso`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify(body ?? { providerId, callbackURL: `${ORIGIN}/` }),
    }),
  );
  if (start.status !== 200) return { start, callback: null, tables, auth };
  const authorizeUrl = new URL((await start.json()).url);

  const callback = await auth.handler(
    new Request(`${ORIGIN}/api/v1/auth/sso/callback?code=auth-code&state=${authorizeUrl.searchParams.get('state')}`, {
      headers: { cookie: cookieHeader(start), origin: ORIGIN },
    }),
  );
  return { start, callback, tables, auth };
};

export const signInViaSso = async (claims: Row, options: SignInOptions = {}) => {
  const { start, callback, tables, auth } = await attemptSsoSignIn(claims, options);
  if (!callback) throw new Error(`sso sign-in start was refused with ${start.status}`);
  return { callback, tables, auth };
};
