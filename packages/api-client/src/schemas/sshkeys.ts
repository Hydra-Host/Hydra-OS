import { SSH_KEY_TYPES } from '@repo/utils';
import { z } from 'zod';
import { PLAIN_TEXT_RULES, plainTextInputSchema } from './plain-text';

export const SshKeyTypeSchema = z.enum(SSH_KEY_TYPES).describe('SSH key algorithm type (OpenSSH public-key prefix)');

export type SshKeyType = z.infer<typeof SshKeyTypeSchema>;

export const SshKeySchema = z.object({
  id: z.string().describe('Unique identifier for the SSH key'),
  dateCreated: z.coerce.date().describe('When the SSH key was created'),
  dateDeleted: z.coerce.date().nullable().describe('When the SSH key was soft-deleted, or null if active'),
  name: z.string().describe('User-assigned name for the SSH key'),
  fingerprint: z.string().describe('Cryptographic fingerprint of the public key'),
  key: z.string().describe('Full public key string'),
  userId: z.string().describe('ID of the user who owns this key'),
});

export type SshKey = z.infer<typeof SshKeySchema>;

export const SshKeyWithUserSchema = SshKeySchema.extend({
  user: z
    .object({
      firstName: z.string().describe('First name of the key owner'),
      lastName: z.string().describe('Last name of the key owner'),
    })
    .describe('User details for the SSH key owner'),
});

export type SshKeyWithUser = z.infer<typeof SshKeyWithUserSchema>;

/** An OpenSSH public key is a few hundred bytes; 16 KiB leaves room for options and a comment. */
export const SSH_KEY_MAX_LENGTH = 16384;

export const CreateSshKeyRequestSchema = z.object({
  name: plainTextInputSchema('SSH key name', null, {
    min: 1,
    max: 100,
    minMessage: 'Name is required',
    maxMessage: 'Name must be at most 100 characters',
  }).describe(`Display name for the new SSH key, trimmed and 1–100 characters. ${PLAIN_TEXT_RULES}`),
  key: z
    .string()
    .max(SSH_KEY_MAX_LENGTH, `SSH key must be at most ${SSH_KEY_MAX_LENGTH} characters`)
    .describe(`Public key content in OpenSSH format, at most ${SSH_KEY_MAX_LENGTH} characters`),
});

export type CreateSshKeyRequest = z.infer<typeof CreateSshKeyRequestSchema>;
