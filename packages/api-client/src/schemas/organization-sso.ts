import { z } from 'zod';

export const LOWERCASE_HOSTNAME_REGEX = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** The shared OIDC callback route (relative to `${API_PREFIX}/auth`) every IdP app registration uses;
 *  single-sourced so the better-auth `redirectURI` and the card's displayed callback URL can't drift. */
export const SSO_CALLBACK_PATH = '/sso/callback';

/** The `error` value of the 403 that the hub returns when a session cannot act in a strict organization. */
export const SSO_SESSION_REQUIRED_ERROR = 'SSO_SESSION_REQUIRED';

export const SSO_LINK_REFUSED_CODE = 'SSO_LINK_REFUSED';
export const SSO_SIGN_UP_REFUSED_CODE = 'SSO_SIGN_UP_REFUSED';
export const SSO_CLAIM_REFUSED_CODE = 'SSO_CLAIM_REFUSED';

export const SsoDomainVerificationBlockSchema = z.object({
  status: z
    .enum(['pending', 'verified', 'superseded'])
    .describe(
      'Whether the domain is proven: pending until the DNS record resolves, superseded when another organization verified it',
    ),
  recordName: z.string().describe('DNS name at which the TXT record must be published'),
  recordValue: z.string().describe('Exact TXT record value to publish at the record name'),
  verifiedAt: z.coerce.date().nullable().describe('When the domain was verified, or null while unverified'),
});

export const OrganizationSsoProviderSchema = z.object({
  providerId: z.string().describe('Unique identifier of the SSO provider, deterministic per organization'),
  issuer: z.string().describe('OIDC issuer URL of the identity provider'),
  domain: z.string().describe('Email domain matched against member sign-ins for this provider'),
  exactDomain: z
    .boolean()
    .describe('Whether only the exact domain matches; when false, subdomains of the domain match too'),
  clientId: z.string().describe('OAuth client ID registered with the identity provider'),
  enabled: z.boolean().describe('Whether SSO sign-in is currently enabled for the organization'),
  required: z.boolean().describe('Whether members on the matched domain must sign in via SSO'),
  rolesClaimName: z
    .string()
    .nullable()
    .describe(
      'Name of the ID-token claim carrying IdP role values to sync into an internal role on every login (e.g. Entra App Roles default "roles"); null disables role-claim sync for this provider',
    ),
  defaultRoleId: z
    .string()
    .nullable()
    .describe(
      'Id of the role a member gets when SSO provisions the membership with no invitation and no mapped role; null means the system Member role',
    ),
  strict: z
    .boolean()
    .describe(
      'Whether members act in the organization only through a session of this provider; owners are not exempt, and only the break-glass account keeps password sign-in',
    ),
  breakGlassUserId: z
    .string()
    .nullable()
    .describe('Id of the one user who keeps password sign-in while strict mode is on, or null when none is named'),
  demoteOnMissingClaim: z
    .boolean()
    .describe(
      'Whether a member whose role claim maps to no role moves to the default role of the provider at SSO sign-in; owner-capable members are never changed',
    ),
  domainVerification: SsoDomainVerificationBlockSchema.describe(
    'Proof-of-control state for the claimed domain; SSO cannot be enabled or required until it is verified',
  ),
  createdAt: z.coerce.date().describe('When the SSO provider was first configured'),
  updatedAt: z.coerce.date().describe('When the SSO provider configuration was last changed'),
});

export type OrganizationSsoProvider = z.infer<typeof OrganizationSsoProviderSchema>;

export const UpsertOrganizationSsoProviderRequestSchema = z.object({
  // HTTPS is enforced in OrganizationSsoService, not here: only the service can tell a new
  // issuer (always HTTPS) from an update that leaves a stored one untouched.
  issuer: z
    .string()
    .url()
    .max(2048)
    .describe('OIDC issuer URL of the identity provider (used for endpoint discovery), 2048 characters at most'),
  domain: z
    .string()
    .max(253, 'Domain must be at most 253 characters')
    .regex(LOWERCASE_HOSTNAME_REGEX, 'Domain must be a lowercase hostname')
    .describe('Email domain to match member sign-ins against (lowercase hostname)'),
  exactDomain: z
    .boolean()
    .optional()
    .describe(
      'Whether only the exact domain matches, with no subdomain match; omit to keep the current value (false on first configuration)',
    ),
  clientId: z.string().min(1).describe('OAuth client ID issued by the identity provider'),
  clientSecret: z
    .string()
    .min(1)
    .optional()
    .describe('OAuth client secret; required on first configuration, omit on update to keep the stored secret'),
  enabled: z
    .boolean()
    .optional()
    .describe(
      'Whether SSO sign-in is enabled; always false until the domain is verified, and true is rejected before that',
    ),
  required: z
    .boolean()
    .optional()
    .describe(
      'Whether members on the matched domain must sign in via SSO; true is rejected until the domain is verified',
    ),
  rolesClaimName: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .nullable()
    .optional()
    .describe(
      'Name of the ID-token claim carrying IdP role values to sync into an internal role on every login (suggested default "roles", Entra\'s default App Roles claim name); omit to keep the current value, null to disable role-claim sync',
    ),
  defaultRoleId: z
    .string()
    .min(1)
    .nullable()
    .optional()
    .describe(
      'Id of the role for a member that SSO provisions with no invitation and no mapped role; omit to keep the current value, null to use the system Member role. The caller must hold every permission of the role, and an owner-capable role is rejected',
    ),
  strict: z
    .boolean()
    .optional()
    .describe(
      'Whether members act in the organization only through a session of this provider; needs required and a break-glass account, and only an owner can change it; omit to keep the current value',
    ),
  breakGlassUserId: z
    .string()
    .min(1)
    .nullable()
    .optional()
    .describe(
      'Id of the user who keeps password sign-in under strict mode: a live owner of the organization who has a password; only an owner can change it; omit to keep the current value, null to clear it while strict mode is off',
    ),
  demoteOnMissingClaim: z
    .boolean()
    .optional()
    .describe(
      'Whether a member whose role claim maps to no role moves to the default role at SSO sign-in; needs a roles claim name and a default role; omit to keep the current value',
    ),
});

export type UpsertOrganizationSsoProviderRequest = z.infer<typeof UpsertOrganizationSsoProviderRequestSchema>;

export const SsoRoleMappingSchema = z.object({
  id: z.string().describe('Unique identifier of the role-mapping entry'),
  externalValue: z.string().describe('Exact external role-claim value asserted by the identity provider, e.g. "Admin"'),
  internalRoleId: z.string().describe('Id of the organization role this external value resolves to'),
  internalRoleName: z.string().describe('Display name of the mapped internal role'),
  createdAt: z.coerce.date().describe('When the mapping was created'),
  updatedAt: z.coerce.date().describe('When the mapping was last changed'),
});

export type SsoRoleMapping = z.infer<typeof SsoRoleMappingSchema>;

export const UpsertSsoRoleMappingRequestSchema = z.object({
  externalValue: z
    .string()
    .trim()
    .min(1, 'External value is required')
    .max(256, 'External value must be at most 256 characters')
    .describe(
      'Exact external role-claim value to map from, matched verbatim against the configured claim, e.g. "Admin"',
    ),
  internalRoleId: z
    .string()
    .min(1, 'Select a role')
    .describe(
      'Id of the organization role to map the external value to; the actor must hold every permission of the role, and an owner-capable role requires an owner-capable actor',
    ),
});

export type UpsertSsoRoleMappingRequest = z.infer<typeof UpsertSsoRoleMappingRequestSchema>;

export const SsoRoleMappingIdParamSchema = z.object({
  mappingId: z.string().describe('Id of the SSO role-mapping entry'),
});

export const VerifySsoDomainResponseSchema = z.object({
  status: z
    .enum(['verified', 'pending', 'failed'])
    .describe(
      'verified when the TXT record was found, pending when it is not published yet, failed when DNS could not be queried',
    ),
  recordName: z.string().describe('DNS name at which the TXT record must be published'),
  recordValue: z.string().describe('Exact TXT record value to publish at the record name'),
  reason: z
    .string()
    .nullable()
    .describe('Human-readable explanation when the status is pending or failed, otherwise null'),
  verifiedAt: z.coerce.date().nullable().describe('When the domain was verified, or null while unverified'),
});

export type VerifySsoDomainResponse = z.infer<typeof VerifySsoDomainResponseSchema>;

export const CheckSsoDomainResponseSchema = z.object({
  ssoAvailable: z
    .boolean()
    .describe('Whether an enabled provider with a verified domain is configured for the email domain'),
});

export type CheckSsoDomainResponse = z.infer<typeof CheckSsoDomainResponseSchema>;

export const SsoRoleMappingTestStatusSchema = z
  .enum(['not-configured', 'configured-untested', 'configured-and-verified'])
  .describe(
    'not-configured: no claim name is set or no mapping entries exist yet; configured-untested: a claim name and at least one mapping exist but no claim value has ever resolved successfully; configured-and-verified: at least one claim value has successfully resolved to a mapped role at a member login',
  );

export const TestSsoConnectionDiscoveryResultSchema = z.object({
  ok: z
    .boolean()
    .describe('Whether the OIDC discovery document was reachable just now; re-checked live, never a cached result'),
  error: z
    .string()
    .nullable()
    .describe('Human-readable reason discovery failed, e.g. an unreachable issuer; null when ok is true'),
});

export const TestSsoConnectionRoleMappingResultSchema = z.object({
  claimNameConfigured: z.boolean().describe('Whether a role-claim name (rolesClaimName) is set for this provider'),
  mappingCount: z
    .number()
    .int()
    .nonnegative()
    .describe('Number of configured external-value-to-internal-role mapping entries'),
  hasOwnerCapableMapping: z
    .boolean()
    .describe('Whether any mapping entry targets an owner-capable role, so the IdP can grant owner access'),
  status: SsoRoleMappingTestStatusSchema,
  lastVerifiedAt: z.coerce
    .date()
    .nullable()
    .describe('When a claim value last successfully resolved to a mapped role for any member, or null if never'),
  lastResolvedRoleName: z
    .string()
    .nullable()
    .describe(
      'Display name of the internal role that last successful resolution produced, or null if never; never the raw claim value or role id',
    ),
});

export const TestSsoConnectionResponseSchema = z.object({
  discovery: TestSsoConnectionDiscoveryResultSchema.describe(
    'Live re-check of the OIDC discovery endpoint, using the same discovery mechanism used when registering or updating the provider',
  ),
  roleMapping: TestSsoConnectionRoleMappingResultSchema.describe(
    'Structural validity of the configured role-claim mapping plus whether it has ever actually resolved successfully',
  ),
  overallStatus: z
    .enum(['ok', 'discovery-failed'])
    .describe(
      'Single summary status for simple rendering: discovery-failed when the discovery document could not be reached, ok otherwise',
    ),
});

export type TestSsoConnectionResponse = z.infer<typeof TestSsoConnectionResponseSchema>;
