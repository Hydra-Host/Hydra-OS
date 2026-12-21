import { organizationSsoProviderId } from '@hydrahost/plugin-sdk';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { type SsoProvider } from '@repo/database';
import {
  decryptSsoClientSecret,
  DEFAULT_OIDC_SCOPES,
  encryptSsoClientSecret,
  ENTRA_EMAIL_VERIFIED_CLAIM,
  ENTRA_MULTI_TENANT_ISSUER_MESSAGE,
  generateSsoVerificationToken,
  isEncryptedSsoClientSecret,
  isEntraIssuer,
  isUnsubstitutedEntraMultiTenantIssuer,
  ssoDiscoveryErrorCode,
  type SsoOidcDiscovery,
} from '@repo/sso';
import { SsoEgressUnavailableError } from 'src/auth/sso-egress/sso-egress-unavailable.error';
import { redactEgressUrl } from 'src/common/egress/egress-policy';
import { getErrorMessage } from 'src/common/error-utils';
import { getDomain } from 'tldts';
import { z } from 'zod';
import { CONSUMER_EMAIL_DOMAINS } from './consumer-email-domains';
import { UNVERIFIED_DOMAIN_STATE, type OrganizationSsoRepository } from './organization-sso.repository';

/** The keys of the stored `oidcConfig` that the hub reads back. Each reader picks the keys that it needs. */
export const StoredOidcConfigSchema = z
  .object({
    clientId: z.string(),
    clientSecret: z.string(),
    issuer: z.string().optional(),
    mapping: z
      .object({ extraFields: z.record(z.string()).optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

const StoredOidcCredentialsSchema = StoredOidcConfigSchema.pick({ clientId: true, clientSecret: true, issuer: true });
const StoredOidcMappingSchema = StoredOidcConfigSchema.pick({ mapping: true });

/** A claim reaches provisioning only when the stored config lists it in `mapping.extraFields`. */
export function storedConfigForwardsClaim(rawOidcConfig: string | null, claimName: string): boolean {
  if (!rawOidcConfig) return false;
  let json: unknown;
  try {
    json = JSON.parse(rawOidcConfig);
  } catch {
    return false;
  }
  const parsed = StoredOidcMappingSchema.safeParse(json);
  if (!parsed.success) return false;
  return Object.values(parsed.data.mapping?.extraFields ?? {}).includes(claimName);
}

export function ssoProviderIdForOrganization(organizationId: string): string {
  return organizationSsoProviderId(organizationId);
}

/** A guarded provider write that matched no row lost to another save or to a delete of the provider. */
export function requireUnchanged(row: SsoProvider | null): SsoProvider {
  if (!row)
    throw new ConflictException('The SSO provider changed while this save was in progress; reload it and try again');
  return row;
}

export function normalizeOrganizationSsoDomain(raw: string): string {
  const domain = raw.trim().toLowerCase();

  if (CONSUMER_EMAIL_DOMAINS.has(domain)) {
    throw new BadRequestException('Consumer email domains cannot be used for organization SSO');
  }

  if (getDomain(domain, { allowPrivateDomains: true }) === null) {
    throw new BadRequestException('Public suffixes cannot be used for organization SSO');
  }

  return domain;
}

function buildOidcConfig(
  discovered: Awaited<ReturnType<SsoOidcDiscovery>>,
  creds: { clientId: string; clientSecret: string },
  extra?: { issuer?: string; base?: Record<string, unknown> | null; rolesClaimName?: string | null; entra?: boolean },
) {
  const readsIdToken = Boolean(extra?.rolesClaimName) || Boolean(extra?.entra);
  return {
    ...(extra?.base ?? {}),
    ...(extra?.issuer ? { issuer: extra.issuer } : {}),
    clientId: creds.clientId,
    clientSecret: creds.clientSecret,
    skipDiscovery: true,
    // Always wins over any scopes carried forward in `extra.base` (e.g. a prior offline_access).
    scopes: [...DEFAULT_OIDC_SCOPES],
    discoveryEndpoint: discovered.discoveryEndpoint,
    authorizationEndpoint: discovered.authorizationEndpoint,
    tokenEndpoint: discovered.tokenEndpoint,
    jwksEndpoint: discovered.jwksEndpoint,
    // A configured roles claim (e.g. Cognito's cognito:groups) often lives only in the ID token, so
    // omit userInfoEndpoint to force @better-auth/sso to read mapping.extraFields from it instead.
    userInfoEndpoint: readsIdToken ? undefined : discovered.userInfoEndpoint,
    tokenEndpointAuthentication: discovered.tokenEndpointAuthentication,
    // better-auth only forwards fields named in `mapping.extraFields` to provisionUser's userInfo;
    // id/email/name repeat its own unmapped defaults, required whenever `mapping` is set at all.
    mapping: readsIdToken
      ? {
          id: 'sub',
          email: 'email',
          name: 'name',
          ...(extra?.entra ? { emailVerified: ENTRA_EMAIL_VERIFIED_CLAIM } : {}),
          ...(extra?.rolesClaimName ? { extraFields: { [extra.rolesClaimName]: extra.rolesClaimName } } : {}),
        }
      : undefined,
  } satisfies z.input<typeof StoredOidcConfigSchema>;
}

export type SsoOidcProviderConfig = ReturnType<typeof buildOidcConfig>;

function serializeOidcConfig(issuer: string, config: SsoOidcProviderConfig): string {
  return JSON.stringify({
    issuer,
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    authorizationEndpoint: config.authorizationEndpoint,
    tokenEndpoint: config.tokenEndpoint,
    tokenEndpointAuthentication: config.tokenEndpointAuthentication || 'client_secret_basic',
    jwksEndpoint: config.jwksEndpoint,
    discoveryEndpoint: config.discoveryEndpoint,
    mapping: config.mapping,
    scopes: config.scopes,
    userInfoEndpoint: config.userInfoEndpoint,
    overrideUserInfo: false,
  });
}

export interface SsoProviderConfigInput {
  issuer: string;
  clientId: string;
  /** Omitted keeps the stored secret. */
  clientSecret?: string;
  /** Omitted keeps the stored value; explicit null clears it. */
  rolesClaimName?: string | null;
  /** The value that this save writes. Omitted keeps the stored value. */
  demoteOnMissingClaim?: boolean;
}

export interface SsoProviderUpdatePlan {
  issuer: string;
  domain: string;
  clientId: string;
  clientSecret: string;
  rolesClaimName: string | null;
  demoteOnMissingClaim: boolean;
  stored: Record<string, unknown> | null;
  issuerChanged: boolean;
  domainChanged: boolean;
  configChanged: boolean;
}

export interface SsoProviderWriterLogger {
  warn(message: string): void;
}

export interface SsoProviderWriterOptions {
  /** Off unless set to true. Only the local simulation seed sets it, for its plain-http Dex issuer. */
  allowHttpIssuer?: boolean;
  /** The organization and the user of the request, for the log line of a failed discovery. */
  describeActor?: () => string;
}

/** One answer for each discovery failure: a caller who could tell them apart could map hosts and ports from the hub. */
export const SSO_ISSUER_UNVERIFIED_MESSAGE = 'The issuer could not be verified.';

/** Provider writes with no request context: no permission check, no actor, no audit line. Callers own those. */
export class OrganizationSsoProviderWriter {
  constructor(
    private readonly repository: Pick<
      OrganizationSsoRepository,
      'create' | 'update' | 'updateIfUnchanged' | 'updateAndUnlinkAccountsIfUnchanged'
    >,
    private readonly discoverOidcConfig: SsoOidcDiscovery,
    private readonly logger: SsoProviderWriterLogger,
    private readonly ssoSecretPepper: string,
    private readonly options: SsoProviderWriterOptions = {},
  ) {}

  parseStoredConfig(raw: string | null) {
    if (!raw) return null;
    const parsed = StoredOidcCredentialsSchema.parse(JSON.parse(raw));
    return { ...parsed, clientSecret: decryptSsoClientSecret(this.ssoSecretPepper, parsed.clientSecret) };
  }

  hasEncryptedSecret(row: Pick<SsoProvider, 'oidcConfig'>): boolean {
    if (!row.oidcConfig) return false;
    return isEncryptedSsoClientSecret(StoredOidcCredentialsSchema.parse(JSON.parse(row.oidcConfig)).clientSecret);
  }

  /** False when another pepper encrypted the stored secret, so this writer can neither compare nor reuse it. */
  hasReadableSecret(row: Pick<SsoProvider, 'providerId' | 'oidcConfig'>): boolean {
    if (!row.oidcConfig) return true;
    const { clientSecret } = StoredOidcCredentialsSchema.parse(JSON.parse(row.oidcConfig));
    try {
      decryptSsoClientSecret(this.ssoSecretPepper, clientSecret);
      return true;
    } catch (error) {
      this.logger.warn(
        `Stored client secret of SSO provider ${row.providerId} does not decrypt with the current secret: ${getErrorMessage(error)}`,
      );
      return false;
    }
  }

  async discoverOrReject(issuer: string) {
    // Microsoft's multi-tenant discovery docs return an unsubstituted `{tenantid}` issuer,
    // which always fails validation below — reject with the actionable fix up front.
    if (isUnsubstitutedEntraMultiTenantIssuer(issuer)) {
      throw new BadRequestException(ENTRA_MULTI_TENANT_ISSUER_MESSAGE);
    }
    try {
      return await this.discoverOidcConfig(issuer);
    } catch (error) {
      if (error instanceof SsoEgressUnavailableError) throw error;
      const code = ssoDiscoveryErrorCode(error);
      const actor = this.options.describeActor?.() ?? 'org=none user=none';
      this.logger.warn(`OIDC discovery failed issuer=${JSON.stringify(redactEgressUrl(issuer))} code=${code} ${actor}`);
      throw new BadRequestException(SSO_ISSUER_UNVERIFIED_MESSAGE);
    }
  }

  async withVerificationToken(row: SsoProvider): Promise<SsoProvider & { domainVerificationToken: string }> {
    if (row.domainVerificationToken) return { ...row, domainVerificationToken: row.domainVerificationToken };
    const updated = await this.repository.update(row.providerId, {
      domainVerificationToken: generateSsoVerificationToken(),
    });
    if (!updated.domainVerificationToken) throw new Error('SSO verification token was not persisted');
    return { ...updated, domainVerificationToken: updated.domainVerificationToken };
  }

  async buildNewConfig(input: {
    issuer: string;
    clientId: string;
    clientSecret: string;
    rolesClaimName: string | null;
  }): Promise<SsoOidcProviderConfig> {
    this.assertHttpsIssuer(input.issuer);

    const discovered = await this.discoverOrReject(input.issuer);

    return buildOidcConfig(
      discovered,
      {
        clientId: input.clientId,
        clientSecret: encryptSsoClientSecret(this.ssoSecretPepper, input.clientSecret),
      },
      { rolesClaimName: input.rolesClaimName, entra: isEntraIssuer(input.issuer) },
    );
  }

  createProvider(
    row: {
      providerId: string;
      organizationId: string;
      userId?: string;
      issuer: string;
      domain: string;
      rolesClaimName: string | null;
      exactDomain?: boolean;
      defaultRoleId?: string | null;
      breakGlassUserId?: string | null;
      demoteOnMissingClaim?: boolean;
    },
    oidcConfig: SsoOidcProviderConfig,
  ) {
    return this.repository.create({
      providerId: row.providerId,
      ...(row.userId ? { userId: row.userId } : {}),
      issuer: row.issuer,
      domain: row.domain,
      oidcConfig: serializeOidcConfig(row.issuer, oidcConfig),
      organizationId: row.organizationId,
      enabled: false,
      required: false,
      domainVerificationToken: generateSsoVerificationToken(),
      rolesClaimName: row.rolesClaimName,
      ...(row.exactDomain !== undefined ? { exactDomain: row.exactDomain } : {}),
      ...(row.defaultRoleId !== undefined ? { defaultRoleId: row.defaultRoleId } : {}),
      ...(row.breakGlassUserId !== undefined ? { breakGlassUserId: row.breakGlassUserId } : {}),
      ...(row.demoteOnMissingClaim !== undefined ? { demoteOnMissingClaim: row.demoteOnMissingClaim } : {}),
    });
  }

  planUpdate(existing: SsoProvider, input: SsoProviderConfigInput, domain: string): SsoProviderUpdatePlan {
    const stored = this.parseStoredConfig(existing.oidcConfig);
    const clientSecret = input.clientSecret ?? stored?.clientSecret;
    if (!clientSecret) {
      throw new BadRequestException('clientSecret is required because no stored secret is available for this provider');
    }

    // Only a new issuer value is held to the HTTPS rule, so a stored non-HTTPS issuer stays editable.
    const issuerChanged = input.issuer !== existing.issuer;
    if (issuerChanged) {
      this.assertHttpsIssuer(input.issuer);
    }

    const rolesClaimName = input.rolesClaimName !== undefined ? input.rolesClaimName : existing.rolesClaimName;
    const domainChanged = domain !== existing.domain;
    const demoteOnMissingClaim = input.demoteOnMissingClaim ?? existing.demoteOnMissingClaim;
    // demotion reads an absent claim as a lost role, and a stored config that does not forward the claim hides it at each sign-in
    const demotesWithoutClaim = Boolean(
      demoteOnMissingClaim && rolesClaimName && !storedConfigForwardsClaim(existing.oidcConfig, rolesClaimName),
    );
    const configChanged =
      issuerChanged ||
      domainChanged ||
      input.clientId !== stored?.clientId ||
      clientSecret !== stored?.clientSecret ||
      // Must rewrite oidcConfig.mapping.extraFields too, which only applyConfigChange does.
      rolesClaimName !== existing.rolesClaimName ||
      demotesWithoutClaim;

    return {
      issuer: input.issuer,
      domain,
      clientId: input.clientId,
      clientSecret,
      rolesClaimName,
      demoteOnMissingClaim,
      stored,
      issuerChanged,
      domainChanged,
      configChanged,
    };
  }

  async applyConfigChange(
    existing: SsoProvider,
    plan: SsoProviderUpdatePlan,
    organizationId: string,
    state: {
      enabled: boolean;
      required: boolean;
      exactDomain?: boolean;
      defaultRoleId?: string | null;
      strict?: boolean;
      breakGlassUserId?: string | null;
    },
  ) {
    const discovered = await this.discoverOrReject(plan.issuer);
    const write = {
      organizationId,
      ...state,
      rolesClaimName: plan.rolesClaimName,
      // the value that planUpdate read to decide whether the config forwards the roles claim
      demoteOnMissingClaim: plan.demoteOnMissingClaim,
      issuer: plan.issuer,
      // ends the strict access of each session that the earlier issuer signed in
      ...(plan.issuerChanged ? { sessionsValidFrom: new Date() } : {}),
      domain: plan.domain,
      oidcConfig: JSON.stringify(
        buildOidcConfig(
          discovered,
          {
            clientId: plan.clientId,
            clientSecret: encryptSsoClientSecret(this.ssoSecretPepper, plan.clientSecret),
          },
          {
            issuer: plan.issuer,
            base: plan.stored,
            rolesClaimName: plan.rolesClaimName,
            entra: isEntraIssuer(plan.issuer),
          },
        ),
      ),
      ...(plan.domainChanged
        ? {
            domainVerificationToken: generateSsoVerificationToken(),
            domainVerifiedAt: null,
            domainSupersededAt: null,
            // strict mode needs a verified domain, also for a caller that passes no strict state
            ...UNVERIFIED_DOMAIN_STATE,
          }
        : {}),
    };

    return requireUnchanged(
      plan.issuerChanged || plan.domainChanged
        ? await this.repository.updateAndUnlinkAccountsIfUnchanged(existing, write)
        : await this.repository.updateIfUnchanged(existing, write),
    );
  }

  private assertHttpsIssuer(issuer: string): void {
    if (this.options.allowHttpIssuer === true) return;
    if (!issuer.startsWith('https://')) {
      throw new BadRequestException('OIDC issuer must use HTTPS');
    }
  }
}
