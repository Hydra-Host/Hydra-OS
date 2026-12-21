import { z } from 'zod';

export const EMAIL_MAX_LENGTH = 254;
export const EMAIL_LOCAL_PART_MAX_LENGTH = 64;

// zod's .email() checks format only; RFC 5321 caps the address at 254 and the local part at 64.
export const EmailSchema = z
  .string()
  .trim()
  .email('Must be a valid email')
  .max(EMAIL_MAX_LENGTH, `Email must be at most ${EMAIL_MAX_LENGTH} characters`)
  .refine((email) => email.lastIndexOf('@') <= EMAIL_LOCAL_PART_MAX_LENGTH, {
    message: `The part before @ must be at most ${EMAIL_LOCAL_PART_MAX_LENGTH} characters`,
  })
  .describe('Email address, at most 254 characters with at most 64 before the @, trimmed');
