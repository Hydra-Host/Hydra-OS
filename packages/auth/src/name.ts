import { APIError } from 'better-auth/api';
import { z } from 'zod';

const SignUpBodySchema = z.record(z.string(), z.unknown());

/** Password sign-up must send both names; only provider-profile sign-ups may leave them to {@link deriveUserName}. */
export function assertSignUpNamesPresent(body: unknown): void {
  const fields = SignUpBodySchema.safeParse(body).data ?? {};
  for (const key of ['firstName', 'lastName']) {
    if (!(key in fields)) {
      throw new APIError('BAD_REQUEST', { message: `${key} is required` });
    }
  }
}

export function deriveUserName(user: { name?: string | null; firstName?: string; lastName?: string }): {
  firstName: string;
  lastName: string;
} {
  const parts = user.name?.trim().split(/\s+/).filter(Boolean) ?? [];
  const firstName = user.firstName || parts[0];
  if (!firstName) {
    throw new APIError('BAD_REQUEST', { code: 'USER_NAME_REQUIRED', message: 'A name is required to create a user.' });
  }
  const lastName = user.lastName || parts.slice(1).join(' ') || parts[0] || firstName;
  return { firstName, lastName };
}
