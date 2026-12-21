import { emailNotAllowedError, type EmailDomainPolicy, type EmailRejectionReason } from './email-domain-policy.ts';
import { SIGN_UP_COMPLETE_PATH, SIGN_UP_REQUEST_CODE_PATH } from './sign-up-schemas.ts';

export type EmailGateFlow = 'sign-up' | 'user-create' | 'email-change';

export interface EmailRejectedEvent {
  flow: EmailGateFlow;
  reason: EmailRejectionReason;
  domain: string | null;
  localPartHash: string | null;
}

export interface EmailGateOptions {
  policy?: Pick<EmailDomainPolicy, 'evaluate'>;
  onRejected?: (event: EmailRejectedEvent) => void | Promise<void>;
}

/** What a gate needs from a better-auth endpoint or database hook context. */
export interface EmailGateRequest {
  request?: unknown;
}

const SIGN_UP_EMAIL_PATHS: ReadonlySet<string> = new Set([
  '/sign-up/email',
  SIGN_UP_REQUEST_CODE_PATH,
  SIGN_UP_COMPLETE_PATH,
]);
const EMAIL_CHANGE_PATHS: ReadonlySet<string> = new Set(['/change-email']);

export const stringField = (body: unknown, field: string): string | undefined => {
  if (typeof body !== 'object' || body === null) return undefined;
  const value: unknown = Reflect.get(body, field);
  return typeof value === 'string' ? value : undefined;
};

export const createEmailGate = ({ policy, onRejected }: EmailGateOptions) => {
  const assertAllowed = async (email: unknown, flow: EmailGateFlow, ctx: EmailGateRequest | null | undefined) => {
    // No HTTP request means the hub itself is calling (boot seeds through auth.api), never a visitor.
    if (!policy || !ctx?.request) return;
    const verdict = policy.evaluate(email);
    if (verdict.reason === null) return;
    try {
      await onRejected?.({
        flow,
        reason: verdict.reason,
        domain: verdict.domain,
        localPartHash: verdict.localPartHash,
      });
    } catch {
      // reporting is best effort, and the refusal below must not depend on it
    }
    throw emailNotAllowedError();
  };

  /** Runs before body validation, so a malformed address gets the same answer as a listed one. */
  const assertRequestAllowed = async (ctx: EmailGateRequest & { path: string; body?: unknown }) => {
    const signUpEmail = SIGN_UP_EMAIL_PATHS.has(ctx.path) ? stringField(ctx.body, 'email') : undefined;
    if (signUpEmail !== undefined) await assertAllowed(signUpEmail, 'sign-up', ctx);
    const newEmail = EMAIL_CHANGE_PATHS.has(ctx.path) ? stringField(ctx.body, 'newEmail') : undefined;
    if (newEmail !== undefined) await assertAllowed(newEmail, 'email-change', ctx);
  };

  return { enabled: policy !== undefined, assertAllowed, assertRequestAllowed };
};

export type EmailGate = ReturnType<typeof createEmailGate>;
