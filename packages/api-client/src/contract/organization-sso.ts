import { initContract } from '@ts-rest/core';
import { z } from 'zod';
import { ErrorResponseSchema, RateLimitedResponseSchema } from '../schemas/index';
import {
  CheckSsoDomainResponseSchema,
  OrganizationSsoProviderSchema,
  SsoRoleMappingIdParamSchema,
  SsoRoleMappingSchema,
  TestSsoConnectionResponseSchema,
  UpsertOrganizationSsoProviderRequestSchema,
  UpsertSsoRoleMappingRequestSchema,
  VerifySsoDomainResponseSchema,
} from '../schemas/organization-sso';
import { type RouteMetadata } from './metadata';
import { authedRoleGatedErrorResponses } from './responses';

const c = initContract();

export const organizationSsoRoutes = c.router({
  checkSsoDomain: {
    method: 'GET',
    path: '/sso/domain-check',
    query: z.object({
      email: z.string().email().describe('Email address whose domain is checked for an enabled SSO provider'),
    }),
    responses: {
      200: CheckSsoDomainResponseSchema,
      400: ErrorResponseSchema,
      429: RateLimitedResponseSchema,
    },
    summary: 'Check whether SSO is available for an email domain',
    description:
      'Public, rate-limited check used by the login page to offer SSO sign-in for a typed email; only verified domains are offered. Returns only an availability boolean and never discloses provider details. A 429 answer states the limit, the window and the time left in rateLimit and in the Retry-After header.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },

  getOrganizationSsoProvider: {
    method: 'GET',
    path: '/organizations/sso-provider',
    responses: {
      ...authedRoleGatedErrorResponses,
      200: OrganizationSsoProviderSchema,
      404: ErrorResponseSchema,
    },
    summary: 'Get the SSO provider for the active organization',
    description:
      'Returns the OIDC SSO provider configured for the active organization, or 404 when none is configured. The client secret is write-only and never returned. Requires organization:configure-sso.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },

  upsertOrganizationSsoProvider: {
    method: 'PUT',
    path: '/organizations/sso-provider',
    body: UpsertOrganizationSsoProviderRequestSchema,
    responses: {
      ...authedRoleGatedErrorResponses,
      200: OrganizationSsoProviderSchema,
      400: ErrorResponseSchema,
      409: ErrorResponseSchema,
      429: RateLimitedResponseSchema,
    },
    summary: 'Create or update the SSO provider for the active organization',
    description:
      'Configures the OIDC SSO provider for the active organization. Returns 400 for consumer email domains, a missing client secret on first configuration, or enabling or requiring SSO before the domain is verified. Changing the domain resets verification and disables SSO. Requires organization:configure-sso. Creating the provider, sending a client secret, changing the issuer, domain, domain match mode, client ID, roles claim, or default role, or turning sign-in on for a provider that is off also requires organization:manage-identity-provider (403 otherwise). A changed configuration or domain match mode also needs an owner-capable actor while a role mapping grants an owner-capable role. Returns 400 when defaultRoleId names no role of the organization, and 403 when the caller does not hold every permission of that role or the role is owner-capable. Returns 403 when a caller who cannot assign the stored default role changes the issuer, client credentials, domain, domain match mode, or roles claim. Returns 409 when another request saved or deleted the provider while this one was in progress, so that no write lands on values that this request did not check; read the provider again and repeat the save. Returns 400 for strict mode without required or without a usable break-glass account, and for demotion without a roles claim name and a default role. Returns 403 when a caller who is not an owner changes strict mode, the break-glass account, or the identity provider of a strict provider. A request that omits the client secret and only turns sign-in off or changes required needs organization:configure-sso alone. Returns 400 with one message, The issuer could not be verified., for each failure of OIDC discovery, and 400 for a domain or an issuer that is reserved for the operator organization. Returns 429 past the save and discovery limits of the organization or the caller, stating the limit, the window and the time left in rateLimit and in the Retry-After header.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },

  verifyOrganizationSsoDomain: {
    method: 'POST',
    path: '/organizations/sso-provider/verify-domain',
    body: z.object({}),
    responses: {
      ...authedRoleGatedErrorResponses,
      200: VerifySsoDomainResponseSchema,
      400: ErrorResponseSchema,
      404: ErrorResponseSchema,
      409: ErrorResponseSchema,
      429: RateLimitedResponseSchema,
    },
    summary: 'Verify the SSO domain by its DNS TXT record',
    description:
      'Looks up the _hydraos-sso TXT record for the provider domain and marks the domain verified when it carries the expected value; answers pending with the record to publish when it is absent and failed when DNS cannot be queried. Returns 400 for a domain or an issuer that is reserved for the operator organization. Rate limited per organization, and a 429 answer states the limit, the window and the time left in rateLimit and in the Retry-After header; requires organization:configure-sso and organization:manage-identity-provider.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },

  deleteOrganizationSsoProvider: {
    method: 'DELETE',
    path: '/organizations/sso-provider',
    body: z.object({}),
    responses: {
      ...authedRoleGatedErrorResponses,
      200: z.object({
        success: z.literal(true).describe('Always true when the SSO provider was deleted'),
      }),
      404: ErrorResponseSchema,
      409: ErrorResponseSchema,
    },
    summary: 'Delete the SSO provider for the active organization',
    description:
      'Removes the OIDC SSO provider configured for the active organization; members revert to password sign-in. Returns 404 when no provider is configured. Returns 403 when a caller who is not an owner removes a strict provider. Returns 409 when a save changed the provider while the removal was in progress. Requires organization:configure-sso and organization:manage-identity-provider.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },

  listSsoRoleMappings: {
    method: 'GET',
    path: '/organizations/sso-provider/role-mappings',
    responses: {
      ...authedRoleGatedErrorResponses,
      200: z.array(SsoRoleMappingSchema),
      404: ErrorResponseSchema,
    },
    summary: 'List the SSO role-claim mappings for the active organization',
    description:
      "Returns every external IdP role-claim value mapped to an internal organization role for the active organization's SSO provider, ordered by external value. Returns 404 when no provider is configured. Requires organization:configure-sso.",
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },

  upsertSsoRoleMapping: {
    method: 'PUT',
    path: '/organizations/sso-provider/role-mappings',
    body: UpsertSsoRoleMappingRequestSchema,
    responses: {
      ...authedRoleGatedErrorResponses,
      200: SsoRoleMappingSchema,
      400: ErrorResponseSchema,
      404: ErrorResponseSchema,
    },
    summary: 'Create or update an SSO role-claim mapping entry',
    description:
      'Creates or replaces the mapping from one external IdP role-claim value to one internal organization role, keyed by the external value. The actor must hold every permission of the target role, and of the role the mapping holds today when it changes, and an owner-capable role requires an owner-capable actor (403 otherwise). Returns 403 for an API key: only a signed-in session can change a role mapping. 404s when no SSO provider is configured for the organization. Requires organization:configure-sso.',
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },

  testOrganizationSsoConnection: {
    method: 'POST',
    path: '/organizations/sso-provider/test-connection',
    body: z.object({}),
    responses: {
      ...authedRoleGatedErrorResponses,
      200: TestSsoConnectionResponseSchema,
      400: ErrorResponseSchema,
      404: ErrorResponseSchema,
      429: RateLimitedResponseSchema,
    },
    summary: 'Live-test the SSO provider configuration for the active organization',
    description:
      "Re-runs OIDC discovery against the provider's issuer right now (never a cached result) and reports the structural validity of its role-claim mapping, together with whether a claim value has ever actually resolved to a mapped role at a member login. Returns 404 when no provider is configured, 400 for a stored domain or issuer that is reserved for the operator organization, and 429 past the test and discovery limits, stating the limit, the window and the time left in rateLimit and in the Retry-After header. Requires organization:configure-sso.",
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },

  deleteSsoRoleMapping: {
    method: 'DELETE',
    path: '/organizations/sso-provider/role-mappings/:mappingId',
    pathParams: SsoRoleMappingIdParamSchema,
    body: z.object({}),
    responses: {
      ...authedRoleGatedErrorResponses,
      200: z.object({
        success: z.literal(true).describe('Always true when the mapping was deleted'),
      }),
      404: ErrorResponseSchema,
    },
    summary: 'Delete an SSO role-claim mapping entry',
    description:
      "Removes one external-role-to-internal-role mapping entry; a member whose claim value matched it keeps their current role and is no longer re-synced from it on later logins. Returns 403 for an API key: only a signed-in session can change a role mapping. Returns 403 when the caller could not assign the role that the mapping grants. Returns 404 when the mapping does not exist for the organization's provider. Requires organization:configure-sso.",
    metadata: { visibility: 'internal' } satisfies RouteMetadata,
  },
});
