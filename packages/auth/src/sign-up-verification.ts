import { runWithTransaction } from '@better-auth/core/context';
import { BASE_ERROR_CODES } from '@better-auth/core/error';
import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthEndpoint } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';

import {
  SIGN_UP_CODE_EXPIRES_IN_SECONDS,
  SIGN_UP_CODE_RESEND_COOLDOWN_SECONDS,
  SIGN_UP_COMPLETE_PATH,
  SIGN_UP_REQUEST_CODE_PATH,
  SignUpCompleteBodySchema,
  SignUpCompleteResponseSchema,
  SignUpModeResponseSchema,
  SignUpRequestCodeBodySchema,
  SignUpRequestCodeResponseSchema,
  type SignUpMode,
} from './sign-up-schemas.ts';

export const SIGN_UP_CODE_MAX_ATTEMPTS = 3;
const DEFAULT_RESPONSE_FLOOR_MS = 500;

export interface SignUpVerificationOptions {
  isEmailDeliveryAvailable: () => boolean;
  sendSignUpCode: (data: { email: string; code: string; expiresIn: number }) => Promise<void>;
  sendExistingAccountNotice?: (data: { user: { email: string; name: string } }) => Promise<void>;
  relaxEmailVerification: boolean;
  allowUnverifiedSignUp: boolean;
  responseFloorMs?: number;
}

type ModeOptions = Pick<
  SignUpVerificationOptions,
  'isEmailDeliveryAvailable' | 'relaxEmailVerification' | 'allowUnverifiedSignUp'
>;

export function resolveSignUpMode(options: ModeOptions): SignUpMode {
  if (options.allowUnverifiedSignUp || options.relaxEmailVerification) return 'unverified';
  return options.isEmailDeliveryAvailable() ? 'verify-first' : 'unavailable';
}

const identifierFor = (email: string) => `sign-up:${email}`;

const hashCode = (secret: string, email: string, code: string) =>
  createHmac('sha256', secret).update(`${email}:${code}`).digest('hex');

const codesMatch = (expected: string, actual: string) => {
  const left = Buffer.from(expected);
  const right = Buffer.from(actual);
  return left.length === right.length && timingSafeEqual(left, right);
};

const parseStoredCode = (value: string) => {
  const index = value.lastIndexOf(':');
  const attempts = Number.parseInt(value.slice(index + 1), 10);
  return { hash: value.slice(0, index), attempts: Number.isFinite(attempts) ? attempts : SIGN_UP_CODE_MAX_ATTEMPTS };
};

const withResponseFloor = async <T>(floorMs: number, run: () => Promise<T>): Promise<T> => {
  const started = Date.now();
  try {
    return await run();
  } finally {
    const remaining = floorMs - (Date.now() - started);
    if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
  }
};

const unavailableError = () =>
  APIError.from('SERVICE_UNAVAILABLE', {
    message: 'Sign-up is unavailable because this server has no email delivery configured',
    code: 'SIGN_UP_EMAIL_NOT_CONFIGURED',
  });

const codeNotRequiredError = () =>
  APIError.from('CONFLICT', {
    message: 'This server does not require a sign-up code',
    code: 'SIGN_UP_CODE_NOT_REQUIRED',
  });

const invalidCodeError = () =>
  APIError.from('BAD_REQUEST', {
    message: 'The code is invalid or has expired',
    code: 'INVALID_OR_EXPIRED_CODE',
  });

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const signUpVerification = (options: SignUpVerificationOptions) => {
  const floorMs = options.responseFloorMs ?? DEFAULT_RESPONSE_FLOOR_MS;
  const requireVerifyFirst = () => {
    const mode = resolveSignUpMode(options);
    if (mode === 'unavailable') throw unavailableError();
    if (mode === 'unverified') throw codeNotRequiredError();
  };
  return {
    id: 'sign-up-verification',
    endpoints: {
      signUpMode: createAuthEndpoint('/sign-up/mode', { method: 'GET' }, async (ctx) =>
        ctx.json(SignUpModeResponseSchema.parse({ mode: resolveSignUpMode(options) })),
      ),
      signUpRequestCode: createAuthEndpoint(
        SIGN_UP_REQUEST_CODE_PATH,
        { method: 'POST', body: SignUpRequestCodeBodySchema },
        async (ctx) => {
          requireVerifyFirst();
          const { email } = ctx.body;
          return withResponseFloor(floorMs, async () => {
            const adapter = ctx.context.internalAdapter;
            const existing = await adapter.findUserByEmail(email);
            if (existing?.user) {
              try {
                await options.sendExistingAccountNotice?.({
                  user: { email: existing.user.email, name: existing.user.name },
                });
              } catch (error) {
                ctx.context.logger.error(`sign-up existing-account notice failed: ${errorMessage(error)}`);
              }
              return ctx.json(SignUpRequestCodeResponseSchema.parse({ success: true }));
            }
            const identifier = identifierFor(email);
            const previous = await adapter.findVerificationValue(identifier);
            if (previous) {
              const issuedAt = new Date(previous.createdAt).getTime();
              if (Date.now() - issuedAt < SIGN_UP_CODE_RESEND_COOLDOWN_SECONDS * 1000) {
                return ctx.json(SignUpRequestCodeResponseSchema.parse({ success: true }));
              }
              await adapter.deleteVerificationByIdentifier(identifier);
            }
            const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
            await adapter.createVerificationValue({
              identifier,
              value: `${hashCode(ctx.context.secret, email, code)}:0`,
              expiresAt: new Date(Date.now() + SIGN_UP_CODE_EXPIRES_IN_SECONDS * 1000),
            });
            try {
              await options.sendSignUpCode({ email, code, expiresIn: SIGN_UP_CODE_EXPIRES_IN_SECONDS });
            } catch (error) {
              ctx.context.logger.error(`sign-up code delivery failed: ${errorMessage(error)}`);
              await adapter.deleteVerificationByIdentifier(identifier);
            }
            return ctx.json(SignUpRequestCodeResponseSchema.parse({ success: true }));
          });
        },
      ),
      signUpComplete: createAuthEndpoint(
        SIGN_UP_COMPLETE_PATH,
        { method: 'POST', body: SignUpCompleteBodySchema },
        async (ctx) => {
          requireVerifyFirst();
          const { email, code, password, firstName, lastName } = ctx.body;
          const name = ctx.body.name ?? `${firstName} ${lastName}`;
          const { minPasswordLength, maxPasswordLength } = ctx.context.password.config;
          if (password.length < minPasswordLength) {
            throw APIError.from('BAD_REQUEST', BASE_ERROR_CODES.PASSWORD_TOO_SHORT);
          }
          if (password.length > maxPasswordLength) {
            throw APIError.from('BAD_REQUEST', BASE_ERROR_CODES.PASSWORD_TOO_LONG);
          }
          const passwordHash = await ctx.context.password.hash(password);
          const adapter = ctx.context.internalAdapter;
          const identifier = identifierFor(email);
          const pending = await adapter.findVerificationValue(identifier);
          if (!pending || new Date(pending.expiresAt).getTime() < Date.now()) throw invalidCodeError();
          const consumed = await adapter.consumeVerificationValue(identifier);
          if (!consumed) throw invalidCodeError();
          const stored = parseStoredCode(consumed.value);
          if (stored.attempts >= SIGN_UP_CODE_MAX_ATTEMPTS) throw invalidCodeError();
          if (!codesMatch(stored.hash, hashCode(ctx.context.secret, email, code))) {
            if (stored.attempts + 1 < SIGN_UP_CODE_MAX_ATTEMPTS) {
              await adapter.createVerificationValue({
                identifier,
                value: `${stored.hash}:${stored.attempts + 1}`,
                expiresAt: new Date(consumed.expiresAt),
              });
            }
            throw invalidCodeError();
          }
          return runWithTransaction(ctx.context.adapter, async () => {
            const existing = await adapter.findUserByEmail(email);
            if (existing?.user) throw invalidCodeError();
            const user = await adapter.createUser(
              { email, name, firstName, lastName, emailVerified: true },
              { method: 'email-password' },
            );
            await adapter.linkAccount({
              userId: user.id,
              providerId: 'credential',
              accountId: user.id,
              password: passwordHash,
            });
            const session = await adapter.createSession(user.id);
            await setSessionCookie(ctx, { session, user });
            return ctx.json(
              SignUpCompleteResponseSchema.parse({
                token: session.token,
                user: { id: user.id, email: user.email, emailVerified: user.emailVerified },
              }),
            );
          });
        },
      ),
    },
  } satisfies BetterAuthPlugin;
};
