import { z } from 'zod';
import { PaginationQuerySchema } from './pagination';
import { PLAIN_TEXT_RULES, plainTextInputSchema } from './plain-text';

export const ApiKeyScopePermissionsSchema = z.array(z.string()).nullable();

export const ApiKeySchema = z.object({
  id: z.string().describe('Unique identifier for the API key'),
  name: z.string().nullable().describe('Human-readable name for the API key'),
  start: z.string().nullable().describe('First few characters of the key for identification'),
  prefix: z.string().nullable().describe('Key prefix (e.g. brk_)'),
  userId: z.string().describe('ID of the user who owns this key'),
  organizationId: z.string().nullable().describe('ID of the organization this key is scoped to'),
  role: z.string().describe('Display name of the role of the key owner'),
  enabled: z.boolean().describe('Whether the key is currently active'),
  expiresAt: z.coerce.date().nullable().describe('Expiration date, or null if the key does not expire'),
  createdAt: z.coerce.date().describe('When the key was created'),
  updatedAt: z.coerce.date().describe('When the key was last updated'),
  requestCount: z.number().describe('Total number of requests made with this key'),
  remaining: z.number().nullable().describe('Remaining requests allowed, or null if unlimited'),
  lastRequest: z.coerce.date().nullable().describe('Timestamp of the most recent request using this key'),
  metadata: z.string().nullable().describe('JSON metadata associated with the key'),
  permissions: ApiKeyScopePermissionsSchema.describe(
    'Permission keys (resource:action) this key is scoped to. A legacy null scope inherits the full live role of the owner, including permissions that an explicit scope can never hold; malformed non-null scope fails closed; explicit scopes are intersected with the owner’s live permissions.',
  ),
});

export type ApiKey = z.infer<typeof ApiKeySchema>;

export const ApiKeyWithCreatorSchema = ApiKeySchema.extend({
  createdByName: z.string().nullable().describe('Display name of the user who created this key'),
  createdByEmail: z.string().describe('Email address of the user who created this key'),
});

export type ApiKeyWithCreator = z.infer<typeof ApiKeyWithCreatorSchema>;

export const CreatedApiKeySchema = ApiKeyWithCreatorSchema.extend({
  key: z.string().describe('The full API key value. Only returned once at creation time and cannot be retrieved again'),
});

export type CreatedApiKey = z.infer<typeof CreatedApiKeySchema>;

export const ApiKeysQuerySchema = PaginationQuerySchema.extend({
  createdByEmail: z.string().optional().describe('Filter API keys by the email of the user who created them'),
});

export type ApiKeysQuery = z.infer<typeof ApiKeysQuerySchema>;

export const API_KEY_MIN_EXPIRES_IN_DAYS = 1;
export const API_KEY_MAX_EXPIRES_IN_DAYS = 365;
const DAY_MILLISECONDS = 24 * 60 * 60 * 1000;
export const API_KEY_MIN_EXPIRES_IN_MILLISECONDS = API_KEY_MIN_EXPIRES_IN_DAYS * DAY_MILLISECONDS;
export const API_KEY_MAX_EXPIRES_IN_MILLISECONDS = API_KEY_MAX_EXPIRES_IN_DAYS * DAY_MILLISECONDS;
export const API_KEY_EXPIRES_IN_MESSAGE = `Expiration must be between ${API_KEY_MIN_EXPIRES_IN_DAYS} and ${API_KEY_MAX_EXPIRES_IN_DAYS} days`;
export const API_KEY_EMPTY_PERMISSIONS_CREATE_MESSAGE =
  'Select at least one permission, or omit the field to inherit the owner’s permissions';
export const API_KEY_EMPTY_PERMISSIONS_UPDATE_MESSAGE =
  'Select at least one permission, or send null to inherit the owner’s permissions';

export const ApiKeyNameSchema = plainTextInputSchema('API key name', null, {
  min: 1,
  max: 32,
  minMessage: 'API key name is required',
  maxMessage: 'Name must be 32 characters or less',
}).describe(`Human-readable API-key name, 1–32 characters once surrounding whitespace is trimmed. ${PLAIN_TEXT_RULES}`);

export const CreateApiKeyRequestSchema = z.object({
  name: ApiKeyNameSchema,
  expiresIn: z
    .number()
    .int()
    .min(API_KEY_MIN_EXPIRES_IN_MILLISECONDS, API_KEY_EXPIRES_IN_MESSAGE)
    .max(API_KEY_MAX_EXPIRES_IN_MILLISECONDS, API_KEY_EXPIRES_IN_MESSAGE)
    .optional()
    .describe(
      `Time in milliseconds until the key expires, from ${API_KEY_MIN_EXPIRES_IN_DAYS} to ${API_KEY_MAX_EXPIRES_IN_DAYS} days. Omit for a non-expiring key`,
    ),
  permissions: z
    .array(z.string())
    .min(1, API_KEY_EMPTY_PERMISSIONS_CREATE_MESSAGE)
    .optional()
    .describe(
      'Permission keys (resource:action) that explicitly restrict this key. Omit the field to inherit: the key then carries the full live role of its owner, including permissions that an explicit scope can never hold. An explicit scope limits the key; an empty array is rejected, so a key cannot be flagged as restricted and still inherit everything.',
    ),
});

export type CreateApiKeyRequest = z.infer<typeof CreateApiKeyRequestSchema>;

export const UpdateApiKeyRequestSchema = z.object({
  permissions: z
    .array(z.string())
    .min(1, API_KEY_EMPTY_PERMISSIONS_UPDATE_MESSAGE)
    .nullable()
    .describe(
      'New explicit permission restriction for the key (resource:action keys). Null restores inheritance: the key then carries the full live role of its owner, including permissions that an explicit scope can never hold. An explicit scope limits the key; an empty array is rejected, so a key cannot be flagged as restricted and still inherit everything.',
    ),
});

export type UpdateApiKeyRequest = z.infer<typeof UpdateApiKeyRequestSchema>;

export const ApiKeyIdParamsSchema = z.object({
  apiKeyId: z.string().describe('Unique identifier of the API key'),
});
