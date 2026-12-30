import { hasTelegrafSecretReference, TELEGRAF_SECRET_REFERENCE_MESSAGE } from '@repo/utils';
import { z } from 'zod';

export { hasTelegrafSecretReference };

// The renderer doubles each `$` into telegraf's escape, so only the secret-store opener is refused.
export const literalConfigStringSchema = z
  .string()
  .refine((value) => !hasTelegrafSecretReference(value), { message: TELEGRAF_SECRET_REFERENCE_MESSAGE });

export const nonEmptyLiteralConfigStringSchema = literalConfigStringSchema.refine((value) => value !== '', {
  message: 'must not be empty',
});
