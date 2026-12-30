import { BASE_ERROR_CODES } from '@better-auth/core/error';
import { personNameInputSchema } from '@repo/api-client';
import { z } from 'zod';

export const SIGN_UP_CODE_EXPIRES_IN_SECONDS = 300;
export const SIGN_UP_CODE_RESEND_COOLDOWN_SECONDS = 60;
export const MAX_PASSWORD_LENGTH = 72;
export const SIGN_UP_REQUEST_CODE_PATH = '/sign-up/request-code';
export const SIGN_UP_COMPLETE_PATH = '/sign-up/complete';
export const PASSWORD_COMPROMISED_CODE = 'PASSWORD_COMPROMISED';
export const SIGN_UP_PASSWORD_ERROR_CODES: ReadonlySet<string> = new Set([
  BASE_ERROR_CODES.PASSWORD_TOO_SHORT.code,
  BASE_ERROR_CODES.PASSWORD_TOO_LONG.code,
  PASSWORD_COMPROMISED_CODE,
]);

export const SIGN_UP_MODES = ['verify-first', 'unverified', 'unavailable'] as const;

export const SignUpModeSchema = z.enum(SIGN_UP_MODES).describe('How password sign-up currently works on this server');

export type SignUpMode = z.infer<typeof SignUpModeSchema>;

export const SignUpModeResponseSchema = z.object({
  mode: SignUpModeSchema,
});

export type SignUpModeResponse = z.infer<typeof SignUpModeResponseSchema>;

export const SignUpRequestCodeBodySchema = z.object({
  email: z.string().trim().toLowerCase().email().describe('Address to prove inbox control of before an account exists'),
});

export const SignUpRequestCodeResponseSchema = z.object({
  success: z.boolean().describe('Always true; identical for new, existing and throttled addresses'),
});

export type SignUpRequestCodeBody = z.infer<typeof SignUpRequestCodeBodySchema>;
export type SignUpRequestCodeResponse = z.infer<typeof SignUpRequestCodeResponseSchema>;

export const SignUpCompleteBodySchema = z.object({
  email: z.string().trim().toLowerCase().email().describe('Address the code was emailed to'),
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/)
    .describe('Six digit code from the email'),
  password: z.string().min(1).describe('Password for the new account'),
  firstName: personNameInputSchema('First name').describe('Given name'),
  lastName: personNameInputSchema('Last name').describe('Family name'),
  name: personNameInputSchema('Name').optional().describe('Display name; defaults to the given and family names'),
});

export type SignUpCompleteBody = z.infer<typeof SignUpCompleteBodySchema>;

export const SignUpCompleteResponseSchema = z.object({
  token: z.string().describe('Session token for the new account'),
  user: z.object({
    id: z.string().describe('New user id'),
    email: z.string().describe('Verified address of the new user'),
    emailVerified: z.boolean().describe('Whether the address is verified; true after a proven code'),
  }),
});

export type SignUpCompleteResponse = z.infer<typeof SignUpCompleteResponseSchema>;
