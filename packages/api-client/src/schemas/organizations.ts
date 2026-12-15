import { TenantType } from '@repo/database/enums';
import { isRecord, type OrganizationContactSource } from '@repo/utils';
import { z } from 'zod';
import { EmailSchema } from './email';
import { zodEnumFromPrisma } from './prisma-enum';

export const TenantTypeSchema = zodEnumFromPrisma(TenantType).describe(
  'Type of tenant: demand-side or supply-side customer',
);
export type { TenantType };

export const OrganizationSchema = z.object({
  id: z.string().describe('Unique identifier for the organization'),
  name: z.string().describe('Display name of the organization'),
  tenantType: TenantTypeSchema.describe('Whether the organization is a demand or supply customer'),
  logo: z.string().nullable().describe('URL to the organization logo image'),
  metadata: z.string().nullable().describe('JSON-encoded metadata for the organization'),
  email: z.string().nullable().optional().describe('Contact email for the organization'),
  country: z.string().nullable().optional().describe('Country where the organization is based'),
  knownAccount: z
    .boolean()
    .describe(
      'Managed GTM flag: when true, inventory self-serve provision is allowed without a reservation invite. Public BOSS ignores this for authorization.',
    ),
  createdAt: z.coerce.date().describe('When the organization was created'),
  updatedAt: z.coerce.date().nullable().describe('When the organization was last updated'),
});

export type Organization = z.infer<typeof OrganizationSchema>;

/** `.trim()` strips only whitespace, so a name of zero-width or format characters survives `.min(1)`. */
const VISIBLE_CHARACTER = /[^\p{Z}\p{Cf}\p{Cc}]/u;

/** In `u` mode a paired surrogate is one code point past U+FFFF, so only an unpaired one falls in the range. */
// eslint-disable-next-line no-control-regex -- intentional: NUL cannot be stored in a postgres text column
const UNSTORABLE_CHARACTER = /[\u0000\uD800-\uDFFF]/u;

export const OrganizationNameSchema = z
  .string()
  .trim()
  .min(1, 'Organization name is required')
  .max(100, 'Organization name must be at most 100 characters')
  .refine((name) => name === '' || VISIBLE_CHARACTER.test(name), 'Organization name is required')
  .refine((name) => !UNSTORABLE_CHARACTER.test(name), 'Organization name contains characters that cannot be stored')
  .describe('Organization name, 1–100 characters once surrounding whitespace is trimmed');

function isJsonObject(value: string): boolean {
  try {
    return isRecord(JSON.parse(value));
  } catch {
    return false;
  }
}

export const OrganizationCountrySchema = z
  .string()
  .trim()
  .max(100)
  .describe('Country where the organization is based, at most 100 characters once surrounding whitespace is trimmed');

export const OrganizationMetadataSchema = z
  .string()
  .trim()
  .max(4096, 'Metadata must be at most 4096 characters')
  .refine(isJsonObject, 'Metadata must be a JSON-encoded object')
  .describe(
    'JSON-encoded object of organization metadata, at most 4096 characters once surrounding whitespace is trimmed',
  );

export const CreateOrganizationRequestSchema = z.object({
  name: OrganizationNameSchema.describe('Name for the new organization (1–100 characters, trimmed)'),
  type: TenantTypeSchema.describe('Tenant type for the new organization'),
});

export type CreateOrganizationRequest = z.infer<typeof CreateOrganizationRequestSchema>;

export const AllowedOrganizationTypesResponseSchema = z.object({
  types: z
    .array(TenantTypeSchema)
    .describe('Tenant types a user is permitted to choose when creating an organization on this instance.'),
});

export type AllowedOrganizationTypesResponse = z.infer<typeof AllowedOrganizationTypesResponseSchema>;

export const UpdateOrganizationRequestSchema = z.object({
  name: OrganizationNameSchema.optional().describe('Updated organization name (1–100 characters, trimmed)'),
  logo: z
    .string()
    .trim()
    .nullable()
    .optional()
    .describe('Updated URL to the organization logo image, with surrounding whitespace removed'),
  email: EmailSchema.nullable().optional().describe('Updated contact email for the organization'),
  country: OrganizationCountrySchema.nullable()
    .optional()
    .describe('Updated country for the organization, at most 100 characters once surrounding whitespace is trimmed'),
  metadata: OrganizationMetadataSchema.nullable()
    .optional()
    .describe('Updated JSON-encoded metadata object, null to clear'),
});

export type UpdateOrganizationRequest = z.infer<typeof UpdateOrganizationRequestSchema>;

export const OrganizationWithRoleSchema = z.object({
  id: z.string().describe('Unique identifier for the organization'),
  name: z.string().describe('Display name of the organization'),
  tenantType: TenantTypeSchema.describe('Whether the organization is a demand or supply customer'),
  logo: z.string().nullable().describe('URL to the organization logo image'),
  role: z
    .string()
    .describe('Current role display name, or "Managed role" when the assignment belongs to a private catalog'),
  assignedRoleId: z
    .string()
    .nullable()
    .describe(
      "ID of the user's assigned OrganizationMemberRole, or null when no role is assigned or the role belongs to a private catalog.",
    ),
  permissions: z
    .array(z.string())
    .describe(
      'The resource:action permission keys granted to the current user within this organization. Drives UI-side `can*` checks. Empty array if no role is assigned.',
    ),
  isDefaultOrg: z.boolean().nullable().describe('Whether this is the default organization for the user'),
});

export type OrganizationWithRole = z.infer<typeof OrganizationWithRoleSchema>;

export const SetActiveResponseSchema = z.object({
  success: z.boolean().describe('Whether the active organization was successfully changed'),
  organizationId: z.string().describe('ID of the newly active organization'),
});

export type SetActiveResponse = z.infer<typeof SetActiveResponseSchema>;

export const OperatorOrganizationsTypeSchema = z.enum(['all', 'supply', 'supplyWithDevices']);
export type OperatorOrganizationsType = z.infer<typeof OperatorOrganizationsTypeSchema>;

export const OperatorOrganizationsQuerySchema = z.object({
  type: OperatorOrganizationsTypeSchema.optional().describe(
    'Which organizations to list: all live organizations, supply customers, or supply customers that supply at least one device. Defaults to all.',
  ),
});

export const OperatorOrganizationSchema = z.object({
  id: z.string().describe('Unique identifier for the organization'),
  name: z.string().describe('Display name of the organization'),
});
export type OperatorOrganization = z.infer<typeof OperatorOrganizationSchema>;

export const InvitationStatusSchema = z
  .enum(['pending', 'accepted', 'rejected', 'canceled', 'expired'])
  .describe(
    "Current status of the invitation. 'expired' is derived at read time when the underlying invitation is still 'pending' in the database but its expiresAt has passed.",
  );
export type InvitationStatus = z.infer<typeof InvitationStatusSchema>;

export const InvitationSchema = z.object({
  id: z.string().describe('Unique identifier for the invitation'),
  email: z.string().describe('Email address the invitation was sent to'),
  inviterId: z.string().describe('ID of the user who sent the invitation'),
  organizationId: z.string().describe('ID of the organization the user is invited to'),
  role: z.string().describe('Display name of the role the invited user will receive upon acceptance'),
  roleId: z
    .string()
    .nullable()
    .describe('ID of the assigned RBAC role, or null when the role is private to another application catalog'),
  status: InvitationStatusSchema.describe('Current status of the invitation'),
  createdAt: z.coerce.date().describe('When the invitation was created'),
  expiresAt: z.coerce.date().describe('When the invitation expires'),
});

export type Invitation = z.infer<typeof InvitationSchema>;

export const CreateInvitationRequestSchema = z.object({
  email: z.string().email('A valid email is required').describe('Email address to send the invitation to'),
  roleId: z
    .string()
    .min(1, 'A role is required')
    .describe('ID of the system or organization-scoped custom role to assign upon acceptance'),
});

export type CreateInvitationRequest = z.infer<typeof CreateInvitationRequestSchema>;

export const InvitationIdParamsSchema = z.object({
  invitationId: z.string().describe('Unique identifier of the invitation'),
});

export const InvitationWithOrganizationSchema = InvitationSchema.extend({
  organizationName: z.string().describe('Name of the organization the invitation is for'),
});

export type InvitationWithOrganization = z.infer<typeof InvitationWithOrganizationSchema>;

export const OrganizationContactOptionSchema = z.object({
  id: z.string().uuid().describe('Id of the organization contact'),
  name: z.string().describe('Full name of the contact'),
  title: z.string().nullable().describe('Job title, or null when the directory contact has none'),
  email: z.string().describe('Email address of the contact'),
  phone: z.string().nullable().describe('Phone number, or null when the directory contact has none'),
}) satisfies z.ZodType<OrganizationContactSource>;

export type OrganizationContactOption = z.infer<typeof OrganizationContactOptionSchema>;

export const OrganizationContactsResponseSchema = z.object({
  contacts: z
    .array(OrganizationContactOptionSchema)
    .describe('Contacts in the current organization directory, ordered by name'),
});

export type OrganizationContactsResponse = z.infer<typeof OrganizationContactsResponseSchema>;
