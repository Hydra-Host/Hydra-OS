import { z } from 'zod';
import {
  API_KEY_EXPIRES_IN_MESSAGE,
  API_KEY_MAX_EXPIRES_IN_DAYS,
  API_KEY_MAX_EXPIRES_IN_MILLISECONDS,
  API_KEY_MIN_EXPIRES_IN_DAYS,
  API_KEY_MIN_EXPIRES_IN_MILLISECONDS,
  ApiKeyNameSchema,
  ApiKeyScopePermissionsSchema,
} from './api-keys';
import { PaginationQuerySchema } from './pagination';

export const SERVICE_USER_EMPTY_PERMISSIONS_MESSAGE = 'Select at least one permission for the service user key';

export const ServiceUserNameSchema = z
  .string()
  .trim()
  .min(1, 'Service user name is required')
  .max(100, 'Name must be 100 characters or less')
  .describe('Human-readable label for the service user, 1–100 characters once surrounding whitespace is trimmed');

export const ServiceUserApiKeySchema = z.object({
  id: z.string().describe('Unique identifier of the API key'),
  name: z.string().nullable().describe('Human-readable name of the API key'),
  start: z.string().nullable().describe('First few characters of the key for identification'),
  expiresAt: z.coerce.date().nullable().describe('Expiration date, or null if the key does not expire'),
  createdAt: z.coerce.date().describe('When the key was minted'),
  lastRequest: z.coerce.date().nullable().describe('Timestamp of the most recent request made with this key'),
  permissions: ApiKeyScopePermissionsSchema.describe(
    'Permission keys (resource:action) the key is scoped to, before the service user’s role caps them. Null when a legacy key inherits the role’s live permissions; empty when the stored scope is malformed and grants nothing',
  ),
});

export type ServiceUserApiKey = z.infer<typeof ServiceUserApiKeySchema>;

export const ServiceUserSchema = z.object({
  id: z.string().describe('Unique identifier of the service user'),
  name: z.string().describe('Human-readable label for the service user'),
  role: z.string().describe('Name of the role assigned to the service user, also when it belongs to a private catalog'),
  roleId: z
    .string()
    .nullable()
    .describe('ID of the role assigned to the service user, or null when the role belongs to a private catalog'),
  disabled: z
    .boolean()
    .describe('Whether the service user has been disabled; a disabled service user’s API keys no longer authenticate'),
  canEnable: z
    .boolean()
    .describe(
      'Whether the organization can enable this disabled service user; false when it is active or was disabled by the platform or an earlier hub release',
    ),
  createdAt: z.coerce.date().describe('When the service user was created'),
  apiKeys: z.array(ServiceUserApiKeySchema).describe('Active API keys owned by the service user in this organization'),
});

export type ServiceUser = z.infer<typeof ServiceUserSchema>;

export const ServiceUsersQuerySchema = PaginationQuerySchema;

export type ServiceUsersQuery = z.infer<typeof ServiceUsersQuerySchema>;

export const CreateServiceUserRequestSchema = z.object({
  name: ServiceUserNameSchema,
  roleId: z
    .string()
    .min(1, 'A role is required')
    .describe('ID of the system or organization-scoped custom role the service user acts with'),
});

export type CreateServiceUserRequest = z.infer<typeof CreateServiceUserRequestSchema>;

export const ServiceUserIdParamsSchema = z.object({
  serviceUserId: z.string().min(1).describe('Unique identifier of the service user'),
});

export const ServiceUserApiKeyParamsSchema = ServiceUserIdParamsSchema.extend({
  apiKeyId: z.string().min(1).describe('Unique identifier of the service user’s API key'),
});

export const MintServiceUserApiKeyRequestSchema = z.object({
  name: ApiKeyNameSchema,
  expiresIn: z
    .number()
    .int()
    .min(API_KEY_MIN_EXPIRES_IN_MILLISECONDS, API_KEY_EXPIRES_IN_MESSAGE)
    .max(API_KEY_MAX_EXPIRES_IN_MILLISECONDS, API_KEY_EXPIRES_IN_MESSAGE)
    .describe(
      `Time in milliseconds until the key expires. Required, from ${API_KEY_MIN_EXPIRES_IN_DAYS} to ${API_KEY_MAX_EXPIRES_IN_DAYS} days`,
    ),
  permissions: z
    .array(z.string())
    .min(1, SERVICE_USER_EMPTY_PERMISSIONS_MESSAGE)
    .describe(
      'Permission keys (resource:action) the key is restricted to. Required and non-empty; each key must be delegable and held by both the caller and the service user’s role',
    ),
});

export type MintServiceUserApiKeyRequest = z.infer<typeof MintServiceUserApiKeyRequestSchema>;

export const MintedServiceUserApiKeySchema = ServiceUserApiKeySchema.extend({
  expiresAt: z.coerce.date().describe('Expiration date. Every key minted for a service user expires'),
  key: z.string().describe('The full API key value. Only returned once at minting and cannot be retrieved again'),
  permissions: z.array(z.string()).describe('Permission keys (resource:action) the key is restricted to'),
});

export type MintedServiceUserApiKey = z.infer<typeof MintedServiceUserApiKeySchema>;
