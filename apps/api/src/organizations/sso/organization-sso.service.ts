import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { contract } from '@repo/api-client';
import { type AuthClient } from '@repo/auth';
import { RbacResolverService, RbacService } from '@repo/auth/rbac';
import { Prisma, type SsoProvider } from '@repo/database';
import {
  domainMatches,
  generateSsoVerificationToken,
  ssoDomainVerificationStatus,
  ssoVerificationLabel,
  ssoVerificationRecordName,
  ssoVerificationRecordValue,
  txtRecordsProve,
  type SsoOidcDiscovery,
} from '@repo/sso';
import { AuthType } from 'src/auth/identity-context';
import { SsoEgressUnavailableError } from 'src/auth/sso-egress/sso-egress-unavailable.error';
import { getSsoSecretPepper } from 'src/auth/sso-secret-pepper';
import { ContextService, type PermissionIntentHandle } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { redactEgressUrl } from 'src/common/egress/egress-policy';
import { getErrorMessage } from 'src/common/error-utils';
import { buildContextEventWrite } from 'src/event-log/context-event-write';
import { EventLogService } from 'src/event-log/event-log.service';
import type { EventLogMetadata } from 'src/event-log/event-log.types';
import { LoggerService } from 'src/logger/logger.service';
import { z } from 'zod';
import {
  OPERATOR_SSO_SEEDED_ROLE_MAPPINGS,
  writeOperatorSsoRoleMappings,
  type OperatorSsoMappingsConfig,
} from './operator-sso-seed';
import {
  normalizeOrganizationSsoDomain,
  OrganizationSsoProviderWriter,
  requireUnchanged,
  ssoProviderIdForOrganization,
} from './organization-sso-provider.writer';
import { OrganizationSsoRepository, UNVERIFIED_DOMAIN_STATE } from './organization-sso.repository';
import { SsoClaimRules, type SsoClaimRefusal } from './sso-claim-rules';
import { type SsoDiscoveryPurpose, SsoDiscoveryBudget } from './sso-discovery-budget';
import { SSO_DOMAIN_TXT_RESOLVER, SsoDomainTxtLookupError, type SsoDomainTxtResolver } from './sso-domain-txt-resolver';
import { SsoProviderWriteThrottle } from './sso-provider-write-throttle';
import { SsoRoleMappingsRepository } from './sso-role-mapping.repository';

type UpsertOrganizationSsoProviderRequest = z.infer<typeof contract.upsertOrganizationSsoProvider.body>;
type VerifySsoDomainResult = z.infer<(typeof contract.verifyOrganizationSsoDomain.responses)[200]>;
type UpsertSsoRoleMappingRequest = z.infer<typeof contract.upsertSsoRoleMapping.body>;
type SsoRoleMappingResult = z.infer<(typeof contract.listSsoRoleMappings.responses)[200]>[number];
type TestSsoConnectionResult = z.infer<(typeof contract.testOrganizationSsoConnection.responses)[200]>;
type TestSsoConnectionDiscoveryResult = TestSsoConnectionResult['discovery'];
type TestSsoConnectionRoleMappingResult = TestSsoConnectionResult['roleMapping'];

type ResolvedRole = Awaited<ReturnType<RbacService['getRoleById']>>;

interface SsoStrictOptions {
  strict: boolean;
  breakGlassUserId: string | null;
  demoteOnMissingClaim: boolean;
}

interface SsoProviderState extends SsoStrictOptions {
  enabled: boolean;
  required: boolean;
  exactDomain: boolean;
  defaultRoleId: string | null;
}

// the response type of the plugin leaves out the row id that its adapter returns
const RegisteredSsoProviderSchema = z.object({ id: z.string() });

type AuditedProviderField = keyof SsoProviderState | 'issuer' | 'domain' | 'rolesClaimName';

// keyed by the write state, so an option that the audit line does not compare fails to compile
const auditedProviderFields = (row: SsoProvider): Record<AuditedProviderField, string | boolean | null> => ({
  issuer: row.issuer,
  domain: row.domain,
  exactDomain: row.exactDomain,
  rolesClaimName: row.rolesClaimName,
  defaultRoleId: row.defaultRoleId,
  enabled: row.enabled,
  required: row.required,
  strict: row.strict,
  breakGlassUserId: row.breakGlassUserId,
  demoteOnMissingClaim: row.demoteOnMissingClaim,
});

// a quoted value cannot add a field to the line: the issuer is a URL that the caller chose
const quoted = (value: string): string => JSON.stringify(value);

const UNVERIFIED_ENABLE_MESSAGE = 'Verify the domain before enabling or requiring SSO';
const STRICT_OWNER_MESSAGE = 'Only an owner can change strict mode or the break-glass account';
const STRICT_CONFIG_OWNER_MESSAGE =
  'Only an owner can change the identity provider, client credentials, domain, domain match mode, or roles claim of a strict provider';
const STRICT_DELETE_OWNER_MESSAGE = 'Only an owner can remove a strict SSO provider';
const BREAK_GLASS_UNUSABLE_MESSAGE = 'The break-glass account must be an owner of this organization who has a password';
const DEFAULT_ROLE_GUARD_MESSAGE =
  'Only a member who can assign the SSO default role can change the identity provider, client credentials, domain, domain match mode, or roles claim';

const CLAIM_REFUSAL_MESSAGES: Record<SsoClaimRefusal, string> = {
  'reserved-domain': 'This domain cannot be used for organization SSO',
  'reserved-issuer': 'This issuer cannot be used for organization SSO',
};

@Injectable()
export class OrganizationSsoService {
  private readonly providerWriter: OrganizationSsoProviderWriter;

  constructor(
    private readonly repository: OrganizationSsoRepository,
    private readonly contextService: ContextService,
    @Inject('AUTH_CLIENT') private readonly authClient: AuthClient,
    @Inject('SSO_OIDC_DISCOVERY') private readonly discoverOidcConfig: SsoOidcDiscovery,
    @Inject(SSO_DOMAIN_TXT_RESOLVER) private readonly txtResolver: SsoDomainTxtResolver,
    @Logger(OrganizationSsoService.name) private readonly logger: LoggerService,
    private readonly roleMappings: SsoRoleMappingsRepository,
    private readonly rbacService: RbacService,
    @Inject(OPERATOR_SSO_SEEDED_ROLE_MAPPINGS) private readonly seededRoleMappings: OperatorSsoMappingsConfig | null,
    @Inject(RbacResolverService)
    private readonly rbacResolver: Pick<RbacResolverService, 'resolveEffectivePermissions'>,
    private readonly discoveryBudget: SsoDiscoveryBudget,
    private readonly eventLog: EventLogService,
    private readonly claimRules: SsoClaimRules,
    private readonly writeThrottle: SsoProviderWriteThrottle,
  ) {
    this.providerWriter = new OrganizationSsoProviderWriter(
      repository,
      (issuer) => this.discoverForRequest(issuer),
      logger,
      getSsoSecretPepper(),
      { describeActor: () => this.describeActor() },
    );
  }

  async checkSsoDomain(email: string): Promise<{ ssoAvailable: boolean }> {
    const domain = email.trim().toLowerCase().split('@')[1];
    if (!domain) return { ssoAvailable: false };
    const providers = await this.repository.findAllVerified();
    const matched = [...providers]
      .sort((a, b) => b.domain.length - a.domain.length)
      .find((provider) => domainMatches(domain, provider));
    return { ssoAvailable: matched?.enabled ?? false };
  }

  /** A read holds the mutating configure permission, so only a refusal records an intent: an allowed read is not a configure action. */
  private requireConfigureSsoRead(): void {
    if (this.contextService.hasPermission('organization', 'configure-sso')) return;
    this.contextService.requirePermission('organization', 'configure-sso');
  }

  async getProvider() {
    this.requireConfigureSsoRead();
    const providerId = ssoProviderIdForOrganization(this.contextService.organizationId);
    const row = await this.repository.findByProviderId(providerId);
    if (!row) {
      throw new NotFoundException('No SSO provider is configured for this organization');
    }
    return this.toResponse(await this.withVerificationToken(row));
  }

  async upsertProvider(headers: HeadersInit, dto: UpsertOrganizationSsoProviderRequest) {
    this.contextService.requirePermission('organization', 'configure-sso');
    const organizationId = this.contextService.organizationId;
    await this.consumeWriteBudget(organizationId, 'save');
    const providerId = ssoProviderIdForOrganization(organizationId);
    const domain = normalizeOrganizationSsoDomain(dto.domain);

    const existing = await this.repository.findByProviderId(providerId);
    const claim = { organizationId, domain, issuer: dto.issuer };
    await this.requireAllowedClaim(claim);
    const verified = Boolean(existing?.domainVerifiedAt) && existing?.domain === domain;
    if (!verified && (dto.enabled === true || dto.required === true || dto.strict === true)) {
      throw new BadRequestException(UNVERIFIED_ENABLE_MESSAGE);
    }
    const required = verified ? (dto.required ?? existing?.required ?? false) : UNVERIFIED_DOMAIN_STATE.required;
    const enabled = verified ? (dto.enabled ?? existing?.enabled ?? false) : UNVERIFIED_DOMAIN_STATE.enabled;
    if (required && !enabled) {
      throw new BadRequestException('SSO sign-in must be enabled to require SSO');
    }

    const exactDomain = dto.exactDomain ?? existing?.exactDomain ?? false;
    const defaultRoleId = await this.resolveDefaultRoleIdForWrite(dto.defaultRoleId, existing, organizationId);
    const rolesClaimName = dto.rolesClaimName !== undefined ? dto.rolesClaimName : (existing?.rolesClaimName ?? null);
    const strictOptions = this.resolveStrictOptions(dto, existing, {
      verified,
      required,
      rolesClaimName,
      defaultRoleId,
    });
    await this.authorizeStrictOptions(strictOptions, existing, defaultRoleId, organizationId);
    const state: SsoProviderState = { enabled, required, exactDomain, defaultRoleId, ...strictOptions };

    const row = existing
      ? await this.updateExisting(existing, dto, domain, organizationId, state)
      : await this.register(dto, domain, providerId, organizationId, headers, state);
    const seeded = existing ? null : await this.writeSeededRoleMappings(providerId, organizationId);
    await this.recordProviderEvent(existing ? 'updated' : 'created', row.issuer, 'SUCCEEDED');
    // after the write: a save that was refused or that failed stored no claim to contest
    if (domain !== existing?.domain) await this.recordContestedClaim(claim);

    const audit = this.contextService.buildAuditPayload();
    this.logger.log(
      `SSO provider ${providerId} ${this.describeWrite(existing, row)} exactDomain=${row.exactDomain} defaultRole=${row.defaultRoleId ?? 'member'} strict=${row.strict} breakGlass=${row.breakGlassUserId ?? 'none'} demote=${row.demoteOnMissingClaim} org=${organizationId}${seeded ? ` seededRoleMappings=[${seeded.join(',')}]` : ''} | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
    );

    return this.toResponse(await this.withVerificationToken(row));
  }

  async deleteProvider() {
    this.contextService.requirePermission('organization', 'configure-sso');
    this.requireIdentityProviderPermission();
    const organizationId = this.contextService.organizationId;
    const providerId = ssoProviderIdForOrganization(organizationId);

    const existing = await this.repository.findByProviderId(providerId);
    if (!existing) {
      throw new NotFoundException('No SSO provider is configured for this organization');
    }
    if (existing.strict) this.requireOwnerForStrictProvider(STRICT_DELETE_OWNER_MESSAGE);

    requireUnchanged(await this.repository.deleteWithLinkedAccountsIfUnchanged(existing));

    const audit = this.contextService.buildAuditPayload();
    this.logger.log(
      `SSO provider ${providerId} deleted issuer=${quoted(existing.issuer)} domain=${quoted(existing.domain)} org=${organizationId} | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
    );

    return { success: true as const };
  }

  /** Names of the changed fields, and both values of the issuer and the domain. Never a secret or the stored config. */
  private describeWrite(before: SsoProvider | null, after: SsoProvider): string {
    if (!before) return `created issuer=${quoted(after.issuer)} domain=${quoted(after.domain)}`;

    const storedBefore = this.parseStoredConfig(before.oidcConfig);
    const storedAfter = this.parseStoredConfig(after.oidcConfig);
    const previous = new Map(Object.entries(auditedProviderFields(before)));
    const changed = [
      ...Object.entries(auditedProviderFields(after))
        .filter(([field, value]) => previous.get(field) !== value)
        .map(([field]) => field),
      ...(storedBefore?.clientId !== storedAfter?.clientId ? ['clientId'] : []),
      ...(storedBefore?.clientSecret !== storedAfter?.clientSecret ? ['clientSecret'] : []),
    ];
    const previousIssuer = before.issuer === after.issuer ? '' : ` previousIssuer=${quoted(before.issuer)}`;
    const previousDomain = before.domain === after.domain ? '' : ` previousDomain=${quoted(before.domain)}`;
    return `updated changed=${changed.join(',') || 'none'} issuer=${quoted(after.issuer)}${previousIssuer} domain=${quoted(after.domain)}${previousDomain}`;
  }

  private async register(
    dto: UpsertOrganizationSsoProviderRequest,
    domain: string,
    providerId: string,
    organizationId: string,
    headers: HeadersInit,
    { exactDomain, defaultRoleId, breakGlassUserId, demoteOnMissingClaim }: SsoProviderState,
  ) {
    this.requireIdentityProviderPermission();
    if (!dto.clientSecret) {
      throw new BadRequestException('clientSecret is required when configuring SSO for the first time');
    }
    await this.consumeDiscoveryBudget();
    const oidcConfig = await this.providerWriter.buildNewConfig({
      issuer: dto.issuer,
      clientId: dto.clientId,
      clientSecret: dto.clientSecret,
      rolesClaimName: dto.rolesClaimName ?? null,
    });

    const identity = this.contextService.identity;
    let registered: unknown;
    try {
      if (identity?.authType === AuthType.ApiKey) {
        return await this.providerWriter.createProvider(
          {
            providerId,
            organizationId,
            userId: identity.user.id,
            issuer: dto.issuer,
            domain,
            rolesClaimName: dto.rolesClaimName ?? null,
            exactDomain,
            defaultRoleId,
            breakGlassUserId,
            demoteOnMissingClaim,
          },
          oidcConfig,
        );
      }
      registered = await this.authClient.api.registerSSOProvider({
        body: { providerId, issuer: dto.issuer, domain, oidcConfig },
        headers,
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('An SSO provider is already configured for this organization');
      }
      throw error;
    }

    let scoped: SsoProvider | null;
    try {
      const { id } = RegisteredSsoProviderSchema.parse(registered);
      scoped = await this.repository.scopeRegistered(id, {
        organizationId,
        enabled: false,
        required: false,
        exactDomain,
        defaultRoleId,
        breakGlassUserId,
        demoteOnMissingClaim,
        domainVerificationToken: generateSsoVerificationToken(),
        rolesClaimName: dto.rolesClaimName ?? null,
      });
    } catch (error) {
      await this.repository.delete(providerId).catch((rollbackError) => {
        this.logger.error(`Failed to roll back orphaned SSO provider ${providerId}: ${getErrorMessage(rollbackError)}`);
      });
      throw error;
    }
    // no rollback: a row that the write did not match is no longer the one this request registered
    return requireUnchanged(scoped);
  }

  /** A new operator provider gets the role mappings that the next hub start would write. A failed write removes the provider, so the create fails and can run again. */
  private async writeSeededRoleMappings(providerId: string, organizationId: string): Promise<string[] | null> {
    const config = this.seededRoleMappings;
    if (config?.organizationId !== organizationId) return null;
    try {
      const deps = { roleMappings: this.roleMappings, rbac: this.rbacService, logger: this.logger };
      const { written } = await writeOperatorSsoRoleMappings(deps, config, providerId);
      return written;
    } catch (error) {
      this.logger.error(
        `Operator SSO role mappings not all written for the new provider ${providerId}; the hub removes the provider and its mappings: ${getErrorMessage(error)}`,
        error instanceof Error ? error.stack : undefined,
      );
      // the two writes share no transaction, and a provider with no mappings gives a first sign-in the default role
      const removed = await this.repository.delete(providerId).then(
        () => true,
        (rollbackError: unknown) => {
          this.logger.error(
            `SSO provider ${providerId} was not removed after the role mapping failure: it exists and its role mappings are not complete. The next hub start writes them: ${getErrorMessage(rollbackError)}`,
          );
          return false;
        },
      );
      const cause = error instanceof Error ? error.name : 'unknown error';
      // a second create of a provider that stayed takes the update path, which writes no mapping
      throw new InternalServerErrorException(
        removed
          ? `The SSO provider was not created: the role mappings of the hub environment were not written (${cause}). Create the provider again.`
          : `The SSO provider exists, but the role mappings of the hub environment were not written (${cause}). The next hub start writes them.`,
        { cause: error },
      );
    }
  }

  private async updateExisting(
    existing: SsoProvider,
    dto: UpsertOrganizationSsoProviderRequest,
    domain: string,
    organizationId: string,
    state: SsoProviderState,
  ) {
    const plan = this.providerWriter.planUpdate(
      existing,
      { ...dto, demoteOnMissingClaim: state.demoteOnMissingClaim },
      domain,
    );
    // the plan carries the demotion value of this save, so the write state names no second one
    const { demoteOnMissingClaim: _carriedByPlan, ...writeState } = state;
    // each of these changes who can sign in through the provider, and so who can get its roles
    const ruleChanged = plan.configChanged || state.exactDomain !== existing.exactDomain;
    // the default role is the role of each member that the provider adds
    const defaultRoleChanged = state.defaultRoleId !== existing.defaultRoleId;
    // a client secret in the body writes the identity source whatever the stored one is, and
    // turning sign-in on makes the stored source live
    const turnsSignInOn = state.enabled && !existing.enabled;
    if (ruleChanged || defaultRoleChanged || dto.clientSecret !== undefined || turnsSignInOn) {
      this.requireIdentityProviderPermission();
    }
    // a caller who moves a strict provider to another identity provider can sign in as each member
    if (existing.strict && ruleChanged) this.requireOwnerForStrictProvider(STRICT_CONFIG_OWNER_MESSAGE);

    if (ruleChanged) {
      await this.requireOwnerForOwnerMappedProvider(existing.providerId, organizationId);
      await this.requireAssignableDefaultRole(state.defaultRoleId, organizationId);
    }

    if (!plan.configChanged) {
      return requireUnchanged(
        await this.repository.updateIfUnchanged(existing, {
          organizationId,
          ...writeState,
          rolesClaimName: plan.rolesClaimName,
          demoteOnMissingClaim: plan.demoteOnMissingClaim,
        }),
      );
    }

    await this.consumeDiscoveryBudget();
    return this.providerWriter.applyConfigChange(existing, plan, organizationId, writeState);
  }

  /** The strict options after this request: an omitted field keeps the stored value, and each state rule holds. */
  private resolveStrictOptions(
    dto: UpsertOrganizationSsoProviderRequest,
    existing: SsoProvider | null,
    state: { verified: boolean; required: boolean; rolesClaimName: string | null; defaultRoleId: string | null },
  ): SsoStrictOptions {
    const strict = state.verified ? (dto.strict ?? existing?.strict ?? false) : UNVERIFIED_DOMAIN_STATE.strict;
    const breakGlassUserId =
      dto.breakGlassUserId !== undefined ? dto.breakGlassUserId : (existing?.breakGlassUserId ?? null);
    const demoteOnMissingClaim = dto.demoteOnMissingClaim ?? existing?.demoteOnMissingClaim ?? false;

    if (strict && !state.required) {
      throw new BadRequestException('Require SSO must be on to turn on strict mode');
    }
    if (strict && !breakGlassUserId) {
      throw new BadRequestException('Strict mode needs a break-glass account');
    }
    if (demoteOnMissingClaim && (!state.rolesClaimName || !state.defaultRoleId)) {
      throw new BadRequestException('Demotion needs a roles claim name and a default role');
    }
    return { strict, breakGlassUserId, demoteOnMissingClaim };
  }

  /** Each check runs only for a value that this request changes, so a save of another field needs no owner. */
  private async authorizeStrictOptions(
    next: SsoStrictOptions,
    existing: SsoProvider | null,
    defaultRoleId: string | null,
    organizationId: string,
  ): Promise<void> {
    const strictChanged = next.strict !== (existing?.strict ?? false);
    const breakGlassChanged = next.breakGlassUserId !== (existing?.breakGlassUserId ?? null);
    if (strictChanged || breakGlassChanged) this.requireOwnerForStrictProvider(STRICT_OWNER_MESSAGE);
    // strict mode removes the owner exemption, so the named account is checked when it changes and when the mode turns on
    if (next.breakGlassUserId && (breakGlassChanged || (strictChanged && next.strict))) {
      await this.requireUsableBreakGlassAccount(next.breakGlassUserId, organizationId);
    }
    if (next.demoteOnMissingClaim !== (existing?.demoteOnMissingClaim ?? false)) {
      await this.requireAssignableDefaultRole(defaultRoleId, organizationId);
    }
  }

  private requireOwnerForStrictProvider(message: string): void {
    if (!this.actorIsOwnerCapable()) throw new ForbiddenException(message);
  }

  private async requireUsableBreakGlassAccount(userId: string, organizationId: string): Promise<void> {
    const candidate = await this.repository.findBreakGlassCandidate(organizationId, userId);
    if (
      !candidate ||
      this.rbacService.userIsBanned(candidate) ||
      !candidate.hasPassword ||
      !(await this.roleIsOwnerCapable(candidate.assignedRoleId))
    ) {
      throw new BadRequestException(BREAK_GLASS_UNUSABLE_MESSAGE);
    }
  }

  // the permission set that the guard resolves for a caller, so a member and a caller with one role get one answer
  private async roleIsOwnerCapable(roleId: string): Promise<boolean> {
    return this.rbacService.isOwnerCapable(await this.rbacResolver.resolveEffectivePermissions(roleId));
  }

  /** An unchanged or cleared default role needs no grant check; a new one must pass the shared role-grant rule. */
  private async resolveDefaultRoleIdForWrite(
    requested: string | null | undefined,
    existing: SsoProvider | null,
    organizationId: string,
  ): Promise<string | null> {
    const stored = existing?.defaultRoleId ?? null;
    if (requested === undefined || requested === stored) return stored;
    if (requested === null) return null;

    let role: ResolvedRole;
    try {
      role = await this.rbacService.getRoleById(requested, organizationId);
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw new BadRequestException('defaultRoleId does not name a role of this organization');
      }
      throw error;
    }
    this.rbacService.assertRoleAssignableBy(role, this.contextService.permissions);
    return role.id;
  }

  private async requireAssignableDefaultRole(defaultRoleId: string | null, organizationId: string): Promise<void> {
    if (defaultRoleId === null) return;
    const role = await this.rbacService.getRoleById(defaultRoleId, organizationId).catch((error: unknown) => {
      if (error instanceof NotFoundException) return null;
      throw error;
    });
    if (!role || !this.rbacService.canAssignRoleBy(role, this.contextService.permissions)) {
      throw new ForbiddenException(DEFAULT_ROLE_GUARD_MESSAGE);
    }
  }

  async verifyDomain(): Promise<VerifySsoDomainResult> {
    this.contextService.requirePermission('organization', 'configure-sso');
    // a verified domain makes the provider usable and displaces the claim of each other organization on it
    this.requireIdentityProviderPermission();
    const organizationId = this.contextService.organizationId;
    const providerId = ssoProviderIdForOrganization(organizationId);

    const found = await this.repository.findByProviderId(providerId);
    if (!found) {
      throw new NotFoundException('No SSO provider is configured for this organization');
    }
    await this.requireAllowedClaim({ organizationId, domain: found.domain, issuer: found.issuer });
    const row = await this.withVerificationToken(found);
    const record = this.recordFor(row);
    if (row.domainVerifiedAt) {
      return { status: 'verified', ...record, reason: null, verifiedAt: row.domainVerifiedAt };
    }

    const outcome = await this.lookupProof(record.recordName, row.domainVerificationToken);
    if (outcome.status !== 'verified') {
      return { ...record, status: outcome.status, reason: outcome.reason, verifiedAt: null };
    }

    const verifiedAt = new Date();
    let count: number;
    try {
      count = await this.repository.markDomainVerified(providerId, row.domain, row.domainVerificationToken, verifiedAt);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('Another organization verified this domain at the same moment. Try again.');
      }
      throw error;
    }
    if (count !== 1) {
      throw new ConflictException('The provider changed while verifying; try again');
    }

    const audit = this.contextService.buildAuditPayload();
    this.logger.log(
      `SSO provider ${providerId} verified domain=${row.domain} org=${organizationId} | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
    );
    return { status: 'verified', ...record, reason: null, verifiedAt };
  }

  async testConnection(): Promise<TestSsoConnectionResult> {
    this.contextService.requirePermission('organization', 'configure-sso');
    const organizationId = this.contextService.organizationId;
    await this.consumeWriteBudget(organizationId, 'connection-test');
    const providerId = ssoProviderIdForOrganization(organizationId);

    const provider = await this.repository.findByProviderId(providerId);
    if (!provider) {
      throw new NotFoundException('No SSO provider is configured for this organization');
    }

    // a stored row that holds a reserved claim gets no request to its issuer
    await this.requireAllowedClaim({ organizationId, domain: provider.domain, issuer: provider.issuer });
    await this.consumeDiscoveryBudget('connection-test');
    const discovery = await this.testDiscovery(provider.issuer);
    const roleMapping = await this.testRoleMapping(provider, organizationId);

    const overallStatus: TestSsoConnectionResult['overallStatus'] = discovery.ok ? 'ok' : 'discovery-failed';

    return { discovery, roleMapping, overallStatus };
  }

  /** Re-runs discovery live (never cached), reusing `discoverOrReject`'s own failure mapping so the
   *  two paths can never report a different reason for the same failure; reports a failure of the issuer and throws a fault of the hub. */
  private async testDiscovery(issuer: string): Promise<TestSsoConnectionDiscoveryResult> {
    try {
      await this.discoverOrReject(issuer);
      return { ok: true, error: null };
    } catch (error) {
      if (error instanceof BadRequestException) return { ok: false, error: error.message };
      throw error;
    }
  }

  private async testRoleMapping(
    provider: SsoProvider,
    organizationId: string,
  ): Promise<TestSsoConnectionRoleMappingResult> {
    const mappings = await this.roleMappings.findAllForProvider(provider.providerId);
    const claimNameConfigured = Boolean(provider.rolesClaimName);
    const mappingCount = mappings.length;

    const hasOwnerCapableMapping = await this.anyMappingOwnerCapable(mappings, organizationId);

    const status: TestSsoConnectionRoleMappingResult['status'] =
      !claimNameConfigured || mappingCount === 0
        ? 'not-configured'
        : provider.lastRoleSyncVerifiedAt
          ? 'configured-and-verified'
          : 'configured-untested';

    const resolvedRole = provider.lastRoleSyncResolvedRoleId
      ? await this.rbacService.getRoleById(provider.lastRoleSyncResolvedRoleId, organizationId).catch(() => null)
      : null;

    return {
      claimNameConfigured,
      mappingCount,
      hasOwnerCapableMapping,
      status,
      lastVerifiedAt: provider.lastRoleSyncVerifiedAt,
      lastResolvedRoleName: resolvedRole?.name ?? null,
    };
  }

  private async lookupProof(
    recordName: string,
    token: string | null,
  ): Promise<{ status: 'verified' } | { status: 'pending' | 'failed'; reason: string }> {
    try {
      const records = await this.txtResolver.resolveTxt(recordName);
      if (token && txtRecordsProve(records, token)) return { status: 'verified' };
      return {
        status: 'pending',
        reason:
          records.length === 0
            ? `No TXT record was found at ${recordName}. DNS changes can take a few minutes to propagate.`
            : `A TXT record exists at ${recordName} but none carries the expected value.`,
      };
    } catch (error) {
      if (error instanceof SsoDomainTxtLookupError && error.kind === 'not-found') {
        return {
          status: 'pending',
          reason: `No TXT record was found at ${recordName}. DNS changes can take a few minutes to propagate.`,
        };
      }
      this.logger.warn(`SSO domain TXT lookup failed for ${recordName}: ${getErrorMessage(error)}`);
      return {
        status: 'failed',
        reason:
          error instanceof SsoDomainTxtLookupError
            ? `${error.message}. Try again shortly.`
            : 'The DNS lookup failed. Try again shortly.',
      };
    }
  }

  private withVerificationToken(row: SsoProvider): Promise<SsoProvider & { domainVerificationToken: string }> {
    return this.providerWriter.withVerificationToken(row);
  }

  private recordFor(row: SsoProvider & { domainVerificationToken: string }) {
    return {
      recordName: ssoVerificationRecordName(row.domain, ssoVerificationLabel()),
      recordValue: ssoVerificationRecordValue(row.domainVerificationToken),
    };
  }

  private discoverOrReject(issuer: string) {
    return this.providerWriter.discoverOrReject(issuer);
  }

  /** A refused claim leaves a log line and an event log row, so an attempt on a domain of another party is visible. */
  private async requireAllowedClaim(claim: Parameters<SsoClaimRules['refusalFor']>[0]): Promise<void> {
    const refusal = await this.claimRules.refusalFor(claim);
    if (!refusal) return;
    this.logger.warn(
      `SSO claim refused reason=${refusal} domain=${quoted(claim.domain)} issuer=${quoted(redactEgressUrl(claim.issuer))} ${this.describeActor()}`,
    );
    await this.recordProviderEvent('claim-refused', claim.issuer, 'FAILED', { reason: refusal, domain: claim.domain });
    throw new BadRequestException(CLAIM_REFUSAL_MESSAGES[refusal]);
  }

  /** A claim on a domain that another organization verified is allowed, since a DNS proof decides the owner, but it is recorded. */
  private async recordContestedClaim(claim: Parameters<SsoClaimRules['refusalFor']>[0]): Promise<void> {
    const holder = await this.claimRules.verifiedHolderElsewhere(claim);
    if (!holder) return;
    this.logger.warn(
      `SSO claim on a domain that another organization verified domain=${quoted(claim.domain)} holder=${holder} ${this.describeActor()}`,
    );
    await this.recordProviderEvent('claim-contested', claim.issuer, 'SUCCEEDED', { domain: claim.domain });
  }

  private describeActor(): string {
    const { organizationId, userId, requestId } = this.contextService;
    return `org=${organizationId} user=${userId} requestId=${requestId ?? 'none'}`;
  }

  private consumeDiscoveryBudget(purpose: SsoDiscoveryPurpose = 'save'): Promise<void> {
    return this.discoveryBudget.consume(this.contextService.organizationId, this.contextService.userId, purpose);
  }

  /** A failed discovery counts toward the lockout and leaves an event log row, whatever the reason of the issuer. A fault of the outbound guard is no such failure and is thrown on. */
  private async discoverForRequest(issuer: string) {
    try {
      return await this.discoverOidcConfig(issuer);
    } catch (error) {
      // a fault of the hub is no failure of the issuer: it counts toward no lockout and is no event of the organization
      if (error instanceof SsoEgressUnavailableError) throw error;
      await this.discoveryBudget.recordFailure(this.contextService.organizationId, this.contextService.userId);
      await this.recordProviderEvent('discovery-failed', issuer, 'FAILED');
      throw error;
    }
  }

  /** The first refused request of a window leaves one event row per counter, so the organization can see the lockout. */
  private consumeWriteBudget(organizationId: string, purpose: SsoDiscoveryPurpose): Promise<void> {
    return this.writeThrottle.consume(organizationId, this.contextService.userId, purpose, (counter, refusal) =>
      this.recordProviderEvent('throttled', undefined, 'FAILED', {
        purpose,
        counter,
        limit: refusal.limit,
        windowSeconds: refusal.windowSeconds,
      }),
    );
  }

  private recordProviderEvent(
    action: 'created' | 'updated' | 'discovery-failed' | 'claim-refused' | 'claim-contested' | 'throttled',
    issuer: string | undefined,
    outcome: 'SUCCEEDED' | 'FAILED',
    details: EventLogMetadata = {},
  ): Promise<void> {
    const issuerOrigin = issuer === undefined ? null : redactEgressUrl(issuer);
    return this.eventLog.recordBestEffort({
      ...buildContextEventWrite(this.contextService, {
        resource: 'sso-provider',
        action,
        actionKey: `sso-provider.${action}`,
        targetId: ssoProviderIdForOrganization(this.contextService.organizationId),
        targetLabel: issuerOrigin,
        metadata: { ...(issuerOrigin === null ? {} : { issuer: issuerOrigin }), ...details },
      }),
      tier: 'ACTIVITY',
      durability: 'BEST_EFFORT',
      outcome,
    });
  }

  /** The provider signs in any account of its domain, so the writes that define it need more than configure-sso. */
  private requireIdentityProviderPermission(): void {
    this.contextService.requirePermission('organization', 'manage-identity-provider');
  }

  private actorIsOwnerCapable(): boolean {
    return this.rbacService.isOwnerCapable(this.contextService.identity?.permissions ?? []);
  }

  private async anyMappingOwnerCapable(
    mappings: readonly { internalRoleId: string }[],
    organizationId: string,
  ): Promise<boolean> {
    const roleIds = [...new Set(mappings.map((mapping) => mapping.internalRoleId))];
    for (const roleId of roleIds) {
      const role = await this.rbacService.getRoleById(roleId, organizationId).catch(() => null);
      if (role?.isOwnerCapable) return true;
    }
    return false;
  }

  private async requireOwnerForOwnerMappedProvider(providerId: string, organizationId: string): Promise<void> {
    if (this.actorIsOwnerCapable()) return;
    const mappings = await this.roleMappings.findAllForProvider(providerId);
    if (await this.anyMappingOwnerCapable(mappings, organizationId)) {
      throw new ForbiddenException(
        'Only an owner can change the identity provider, client credentials, domain, domain match mode, or roles claim while a role mapping grants an owner-capable role',
      );
    }
  }

  private parseStoredConfig(raw: string | null) {
    return this.providerWriter.parseStoredConfig(raw);
  }

  private toResponse(row: SsoProvider & { domainVerificationToken: string }) {
    const stored = this.parseStoredConfig(row.oidcConfig);
    return {
      providerId: row.providerId,
      issuer: row.issuer,
      domain: row.domain,
      exactDomain: row.exactDomain,
      clientId: stored?.clientId ?? '',
      enabled: row.enabled,
      required: row.required,
      rolesClaimName: row.rolesClaimName,
      defaultRoleId: row.defaultRoleId,
      strict: row.strict,
      breakGlassUserId: row.breakGlassUserId,
      demoteOnMissingClaim: row.demoteOnMissingClaim,
      domainVerification: {
        status: ssoDomainVerificationStatus(row),
        ...this.recordFor(row),
        verifiedAt: row.domainVerifiedAt,
      },
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  async listRoleMappings(): Promise<SsoRoleMappingResult[]> {
    this.requireConfigureSsoRead();
    const organizationId = this.contextService.organizationId;
    const providerId = ssoProviderIdForOrganization(organizationId);

    const provider = await this.repository.findByProviderId(providerId);
    if (!provider) {
      throw new NotFoundException('No SSO provider is configured for this organization');
    }

    const mappings = await this.roleMappings.findAllForProvider(providerId);
    return mappings.map((mapping) => this.toMappingResponse(mapping));
  }

  async upsertRoleMapping(dto: UpsertSsoRoleMappingRequest): Promise<SsoRoleMappingResult> {
    this.requireSessionForMappingChange(this.contextService.requirePermission('organization', 'configure-sso'));
    const organizationId = this.contextService.organizationId;
    const providerId = ssoProviderIdForOrganization(organizationId);

    const provider = await this.repository.findByProviderId(providerId);
    if (!provider) {
      throw new NotFoundException('No SSO provider is configured for this organization');
    }

    const actorPermissions = this.contextService.permissions;
    const externalValue = dto.externalValue.trim();
    // the lock that every other grant of a role takes, so a count of the holders of a role taken under it stays true
    const { mapping, previousRoleId } = await this.rbacService.withOwnerLock(organizationId, async (tx) => {
      const role = await this.rbacService.getRoleById(dto.internalRoleId, organizationId, tx);
      // a mapping assigns the role at sign-in, so it takes the same check as a direct assignment
      this.rbacService.assertRoleAssignableBy(role, actorPermissions, true);

      const existing = await this.roleMappings.findByExternalValue(providerId, externalValue, tx);
      if (existing && existing.internalRoleId !== dto.internalRoleId) {
        await this.assertStoredMappingRoleAssignable(existing.internalRoleId, organizationId, actorPermissions, tx);
      }
      return {
        mapping: await this.roleMappings.upsert(providerId, externalValue, dto.internalRoleId, tx),
        previousRoleId: existing?.internalRoleId ?? null,
      };
    });

    const audit = this.contextService.buildAuditPayload();
    this.logger.log(
      `SSO role mapping ${providerId}:${externalValue} -> role=${dto.internalRoleId} (was ${previousRoleId ?? 'none'}) org=${organizationId} | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
    );

    return this.toMappingResponse(mapping);
  }

  async deleteRoleMapping(mappingId: string): Promise<{ success: true }> {
    this.requireSessionForMappingChange(this.contextService.requirePermission('organization', 'configure-sso'));
    const organizationId = this.contextService.organizationId;
    const providerId = ssoProviderIdForOrganization(organizationId);

    const found = await this.roleMappings.findByIdForProvider(mappingId, providerId);
    if (!found) {
      throw new NotFoundException('SSO role mapping not found');
    }

    const actorPermissions = this.contextService.permissions;
    const existing = await this.rbacService.withOwnerLock(organizationId, async (tx) => {
      const current = await this.roleMappings.findByIdForProvider(mappingId, providerId, tx);
      if (!current) {
        throw new NotFoundException('SSO role mapping not found');
      }
      await this.assertStoredMappingRoleAssignable(current.internalRoleId, organizationId, actorPermissions, tx);
      await this.roleMappings.delete(mappingId, tx);
      return current;
    });

    const audit = this.contextService.buildAuditPayload();
    this.logger.log(
      `SSO role mapping ${mappingId} (${providerId}:${existing.externalValue}) deleted org=${organizationId} | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
    );

    return { success: true };
  }

  private requireSessionForMappingChange(permissionIntent: PermissionIntentHandle | undefined): void {
    if (this.contextService.identity?.authType === AuthType.ApiKey) {
      // finalize the allowed intent of the passed gate so a refused key leaves one denied row, not a failed one too
      if (permissionIntent) this.contextService.finalizeIntents([permissionIntent]);
      this.contextService.pushIntent('organization', 'configure-sso', true);
      throw new ForbiddenException('Role mappings can be changed only from a signed-in session');
    }
  }

  /** A role that is archived or gone grants nothing, so a mapping that still names it can be changed or removed by anyone who may configure SSO. */
  private async assertStoredMappingRoleAssignable(
    roleId: string,
    organizationId: string,
    actorPermissions: ReadonlySet<string>,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    let storedRole: ResolvedRole;
    try {
      storedRole = await this.rbacService.getRoleById(roleId, organizationId, tx);
    } catch (error) {
      if (error instanceof NotFoundException) return;
      throw error;
    }
    this.rbacService.assertRoleAssignableBy(storedRole, actorPermissions, true);
  }

  private toMappingResponse(mapping: {
    id: string;
    externalValue: string;
    internalRoleId: string;
    internalRole?: { name: string } | null;
    createdAt: Date;
    updatedAt: Date;
  }): SsoRoleMappingResult {
    return {
      id: mapping.id,
      externalValue: mapping.externalValue,
      internalRoleId: mapping.internalRoleId,
      internalRoleName: mapping.internalRole?.name ?? '',
      createdAt: mapping.createdAt,
      updatedAt: mapping.updatedAt,
    };
  }
}
