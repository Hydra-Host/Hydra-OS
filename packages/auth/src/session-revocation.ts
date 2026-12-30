import { findPasswordResetUserId } from '@repo/sso';
import type { BetterAuthPlugin } from 'better-auth';
import { createAuthMiddleware, isAPIError } from 'better-auth/api';

type UserSource = 'session' | 'session-keep-caller' | 'reset-token';

// One entry per route: how the hook finds the user and whether the caller's own session survives.
const REVOKING_ROUTES = {
  '/revoke-sessions': 'session',
  '/revoke-other-sessions': 'session-keep-caller',
  '/change-password': 'session',
  '/reset-password': 'reset-token',
} as const satisfies Record<string, UserSource>;

type RevokingPath = keyof typeof REVOKING_ROUTES;

const isRevokingPath = (path: string | undefined): path is RevokingPath =>
  path !== undefined && Object.keys(REVOKING_ROUTES).includes(path);

// The SPA build compiles this file with an ES2020 lib, which has neither AggregateError nor the Error cause option.
export class SessionEndError extends Error {
  readonly errors: unknown[];
  readonly cause: unknown;

  constructor(errors: unknown[], message: string, cause: unknown) {
    super(message);
    this.name = 'SessionEndError';
    this.errors = errors;
    this.cause = cause;
  }
}

// The adapter caps a read without an explicit limit at 100 rows.
export const SESSION_PAGE_SIZE = 500;

interface SessionPageQuery {
  model: string;
  where: { field: string; value: string; operator?: 'gt' }[];
  select: string[];
  sortBy: { field: string; direction: 'asc' | 'desc' };
  limit: number;
}

interface SessionRow {
  id: string;
  token: string;
  expiresAt: Date;
}

interface StoredSessions {
  userId: string;
  tokens: string[];
  keepToken?: string;
}

// Session tokens read from the database before the route runs, keyed on `ctx.context` (one per request).
const storedSessionsByRequest = new WeakMap<object, StoredSessions>();

// Keyset paging on id: a row deleted between two page reads cannot move a later row out of the next page.
// Expired rows are left out: they cannot authenticate and their cache entries are gone with their expiry.
const readAllSessionTokens = async (
  adapter: { findMany: <T>(query: SessionPageQuery) => Promise<T[]> },
  userId: string,
): Promise<string[]> => {
  const now = Date.now();
  const tokens: string[] = [];
  let lastId: string | undefined;
  for (;;) {
    const where: SessionPageQuery['where'] = [{ field: 'userId', value: userId }];
    if (lastId !== undefined) where.push({ field: 'id', value: lastId, operator: 'gt' });
    const page = await adapter.findMany<SessionRow>({
      model: 'session',
      where,
      select: ['id', 'token', 'expiresAt'],
      sortBy: { field: 'id', direction: 'asc' },
      limit: SESSION_PAGE_SIZE,
    });
    for (const row of page) {
      if (new Date(row.expiresAt).getTime() > now) tokens.push(row.token);
    }
    const last = page.at(-1);
    if (!last || page.length < SESSION_PAGE_SIZE) return tokens;
    lastId = last.id;
  }
};

const matchesRevokingPath = (ctx: { path?: string }) => isRevokingPath(ctx.path);

const assertNever = (value: never): never => {
  throw new Error(`unhandled user source ${String(value)}`);
};

// The database rows are authoritative for which sessions a user has: end every one of them by token,
// whether or not the cached session list names it.
export const endStoredSessionsOnRevoke = () =>
  ({
    id: 'end-stored-sessions-on-revoke',
    hooks: {
      before: [
        {
          matcher: matchesRevokingPath,
          handler: createAuthMiddleware(async (ctx) => {
            if (!isRevokingPath(ctx.path)) return;
            const source = REVOKING_ROUTES[ctx.path];
            let userId: string | undefined;
            let keepToken: string | undefined;
            switch (source) {
              case 'session':
              case 'session-keep-caller': {
                const sessionToken = await ctx.getSignedCookie(
                  ctx.context.authCookies.sessionToken.name,
                  ctx.context.secret,
                );
                if (!sessionToken) return;
                const current = await ctx.context.internalAdapter.findSession(sessionToken);
                if (!current) return;
                userId = current.user.id;
                if (source === 'session-keep-caller') keepToken = current.session.token;
                break;
              }
              case 'reset-token':
                userId = await findPasswordResetUserId(ctx.body, ctx.query, (identifier) =>
                  ctx.context.internalAdapter.findVerificationValue(identifier),
                );
                break;
              default:
                return assertNever(source);
            }
            if (!userId) return;
            const tokens = await readAllSessionTokens(ctx.context.adapter, userId);
            storedSessionsByRequest.set(ctx.context, { userId, tokens, keepToken });
          }),
        },
      ],
      after: [
        {
          matcher: matchesRevokingPath,
          handler: createAuthMiddleware(async (ctx) => {
            if (isAPIError(ctx.context.returned)) return;
            const stored = storedSessionsByRequest.get(ctx.context);
            if (!stored) return;
            storedSessionsByRequest.delete(ctx.context);
            const tokens = stored.tokens.filter((token) => token !== stored.keepToken);
            if (tokens.length === 0) return;
            let batchError: unknown;
            try {
              await ctx.context.internalAdapter.deleteSessions(tokens);
              return;
            } catch (error) {
              // the batch stops at the first storage error, so retry each token on its own
              batchError = error;
            }
            const failures: unknown[] = [];
            for (const token of tokens) {
              try {
                await ctx.context.internalAdapter.deleteSessions([token]);
              } catch (error) {
                failures.push(error);
              }
            }
            if (failures.length === 0) return;
            const message = `could not end ${failures.length} of ${tokens.length} sessions`;
            ctx.context.logger.error(`${message} of user ${stored.userId} on ${ctx.path}`);
            // The route already succeeded; the caller gets a server error so a client does not treat the revoke as complete.
            throw new SessionEndError(failures, message, batchError);
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;
