import { Injectable } from '@nestjs/common';
import { type Prisma, type SsoProvider } from '@repo/database';
import { PrismaClient } from 'src/prisma/prisma.client';

export interface SsoProviderWrite {
  organizationId?: string;
  enabled?: boolean;
  required?: boolean;
  issuer?: string;
  sessionsValidFrom?: Date;
  domain?: string;
  oidcConfig?: string;
  domainVerificationToken?: string;
  domainVerifiedAt?: Date | null;
  domainSupersededAt?: Date | null;
  rolesClaimName?: string | null;
  exactDomain?: boolean;
  defaultRoleId?: string | null;
  strict?: boolean;
  breakGlassUserId?: string | null;
  demoteOnMissingClaim?: boolean;
}

export interface SsoProviderCreate extends SsoProviderWrite {
  providerId: string;
  userId?: string;
  issuer: string;
  domain: string;
  oidcConfig: string;
}

/** Everything `isRoleLockedByIdp` needs to decide whether a member's role is IdP-managed, in one query. */
export interface SsoLockGateInfo {
  domain: string;
  exactDomain: boolean;
  enabled: boolean;
  rolesClaimName: string | null;
  roleMappingCount: number;
}

export interface SsoProvisioningRule {
  domain: string;
  exactDomain: boolean;
  defaultRoleId: string | null;
}

/** What the write path needs to decide whether a member can be the break-glass account. */
export interface BreakGlassCandidate {
  assignedRoleId: string;
  banned: boolean;
  banExpires: Date | null;
  hasPassword: boolean;
}

export interface SsoRoleSyncDiagnostic {
  claimValue: string | null;
  resolvedRoleId: string;
  verifiedAt: Date;
}

/** What a provider loses with its verified domain. */
export const UNVERIFIED_DOMAIN_STATE = { enabled: false, required: false, strict: false } as const;

type ColumnOutsideUnchangedGuard =
  | 'samlConfig'
  | 'providerId'
  | 'userId'
  | 'organizationId'
  | 'domainVerificationToken'
  | 'domainSupersededAt'
  | 'lastRoleSyncVerifiedAt'
  | 'lastRoleSyncClaimValue'
  | 'lastRoleSyncResolvedRoleId'
  | 'createdAt'
  | 'updatedAt';

// every value that decides who can sign in and which role a member gets; not updatedAt, which a sign-in bumps.
// a new column of SsoProvider fails the build here until it is compared below or is listed above
function unchangedSince(read: SsoProvider): Omit<SsoProvider, ColumnOutsideUnchangedGuard> {
  return {
    id: read.id,
    enabled: read.enabled,
    required: read.required,
    issuer: read.issuer,
    domain: read.domain,
    domainVerifiedAt: read.domainVerifiedAt,
    oidcConfig: read.oidcConfig,
    exactDomain: read.exactDomain,
    sessionsValidFrom: read.sessionsValidFrom,
    rolesClaimName: read.rolesClaimName,
    defaultRoleId: read.defaultRoleId,
    strict: read.strict,
    breakGlassUserId: read.breakGlassUserId,
    demoteOnMissingClaim: read.demoteOnMissingClaim,
  };
}

@Injectable()
export class OrganizationSsoRepository {
  constructor(private readonly prisma: PrismaClient) {}

  findByProviderId(providerId: string) {
    return this.prisma.ssoProvider.findUnique({ where: { providerId } });
  }

  /** The configured operator organization, or the one that holds the designation flag when none is configured. */
  async findOperatorOrganizationId(configuredId: string | null): Promise<string | null> {
    if (configuredId) return configuredId;
    const flagged = await this.prisma.organization.findFirst({
      where: { isInstanceOperator: true },
      select: { id: true },
    });
    return flagged?.id ?? null;
  }

  async findOrganizationIdOfProvider(providerId: string): Promise<string | null> {
    const provider = await this.prisma.ssoProvider.findUnique({
      where: { providerId },
      select: { organizationId: true },
    });
    return provider?.organizationId ?? null;
  }

  async isProviderOfOrganization(providerId: string, organizationId: string): Promise<boolean> {
    return (await this.findOrganizationIdOfProvider(providerId)) === organizationId;
  }

  /** Verified or not: the organization sets its own domains. */
  async findDomainsOfOrganization(organizationId: string): Promise<string[]> {
    const providers = await this.prisma.ssoProvider.findMany({ where: { organizationId }, select: { domain: true } });
    return providers.map((provider) => provider.domain);
  }

  findAllVerified() {
    return this.prisma.ssoProvider.findMany({ where: { domainVerifiedAt: { not: null } } });
  }

  /** The claims of the operator organization: no other organization can take their domain or their issuer. */
  findOperatorClaims(
    operatorOrganizationId: string | null = null,
  ): Promise<{ organizationId: string | null; domain: string; issuer: string }[]> {
    return this.prisma.ssoProvider.findMany({
      where: {
        organization: operatorOrganizationId
          ? { OR: [{ isInstanceOperator: true }, { id: operatorOrganizationId }] }
          : { isInstanceOperator: true },
      },
      select: { organizationId: true, domain: true, issuer: true },
    });
  }

  async isOperatorOrganization(organizationId: string): Promise<boolean> {
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { isInstanceOperator: true },
    });
    return organization?.isInstanceOperator === true;
  }

  // the partial unique index allows one verified row for a domain, and Prisma cannot name it for findUnique
  findVerifiedClaimOfDomain(domain: string): Promise<{ organizationId: string | null } | null> {
    return this.prisma.ssoProvider.findFirst({
      where: { domain, domainVerifiedAt: { not: null } },
      select: { organizationId: true },
    });
  }

  async findStrictByBreakGlassUser(userId: string): Promise<{ providerId: string; organizationId: string }[]> {
    const providers = await this.prisma.ssoProvider.findMany({
      where: { breakGlassUserId: userId, strict: true, organizationId: { not: null } },
      select: { providerId: true, organizationId: true },
    });
    return providers.flatMap(({ providerId, organizationId }) =>
      organizationId ? [{ providerId, organizationId }] : [],
    );
  }

  /** One query for the role-edit lock gate: domain, enabled, claim name, and mapping count. */
  async findLockGateInfo(organizationId: string): Promise<SsoLockGateInfo | null> {
    const provider = await this.prisma.ssoProvider.findFirst({
      where: { organizationId },
      select: {
        domain: true,
        exactDomain: true,
        enabled: true,
        rolesClaimName: true,
        _count: { select: { roleMappings: true } },
      },
    });
    if (!provider) return null;
    return {
      domain: provider.domain,
      exactDomain: provider.exactDomain,
      enabled: provider.enabled,
      rolesClaimName: provider.rolesClaimName,
      roleMappingCount: provider._count.roleMappings,
    };
  }

  /** Pinned to one organization, so an id of a user outside it finds no candidate. */
  async findBreakGlassCandidate(organizationId: string, userId: string): Promise<BreakGlassCandidate | null> {
    const member = await this.prisma.member.findFirst({
      where: { organizationId, userId, deletedAt: null },
      select: {
        assignedRoleId: true,
        user: {
          select: {
            banned: true,
            banExpires: true,
            _count: { select: { accounts: { where: { providerId: 'credential' } } } },
          },
        },
      },
    });
    if (!member) return null;
    return {
      assignedRoleId: member.assignedRoleId,
      banned: member.user.banned,
      banExpires: member.user.banExpires,
      hasPassword: member.user._count.accounts > 0,
    };
  }

  findProvisioningRule(providerId: string, tx?: Prisma.TransactionClient): Promise<SsoProvisioningRule | null> {
    return (tx ?? this.prisma).ssoProvider.findUnique({
      where: { providerId },
      select: { domain: true, exactDomain: true, defaultRoleId: true },
    });
  }

  /** Best-effort "most-recent-success" snapshot of role-claim resolution; last-write-wins, not a history. */
  recordRoleSyncDiagnostic(providerId: string, diagnostic: SsoRoleSyncDiagnostic) {
    return this.prisma.ssoProvider.update({
      where: { providerId },
      data: {
        lastRoleSyncVerifiedAt: diagnostic.verifiedAt,
        lastRoleSyncClaimValue: diagnostic.claimValue,
        lastRoleSyncResolvedRoleId: diagnostic.resolvedRoleId,
      },
    });
  }

  create(data: SsoProviderCreate) {
    return this.prisma.ssoProvider.create({ data });
  }

  update(providerId: string, data: SsoProviderWrite) {
    return this.prisma.ssoProvider.update({ where: { providerId }, data });
  }

  /** Compare-and-swap on the row that the write checks read; null means it changed or was deleted since. */
  async updateIfUnchanged(read: SsoProvider, data: SsoProviderWrite): Promise<SsoProvider | null> {
    const [row] = await this.prisma.ssoProvider.updateManyAndReturn({ where: unchangedSince(read), data });
    return row ?? null;
  }

  /** The accounts go only when the compare-and-swap of `updateIfUnchanged` lands. */
  updateAndUnlinkAccountsIfUnchanged(read: SsoProvider, data: SsoProviderWrite): Promise<SsoProvider | null> {
    return this.prisma.$transaction(async (tx) => {
      const [row] = await tx.ssoProvider.updateManyAndReturn({ where: unchangedSince(read), data });
      if (!row) return null;
      await tx.account.deleteMany({ where: { providerId: read.providerId } });
      return row;
    });
  }

  /** The plugin registers a row with no organization and each hub save sets one, so null means another write got there first. */
  async scopeRegistered(id: string, data: SsoProviderWrite & { organizationId: string }): Promise<SsoProvider | null> {
    const [row] = await this.prisma.ssoProvider.updateManyAndReturn({ where: { id, organizationId: null }, data });
    return row ?? null;
  }

  /** Displaces other claims on the domain, then verifies via compare-and-swap; count !== 1 means the row changed or was deleted mid-lookup. */
  async markDomainVerified(
    providerId: string,
    domain: string,
    verificationToken: string,
    verifiedAt: Date,
    state?: { enabled: boolean },
  ) {
    const [, { count }] = await this.prisma.$transaction([
      this.prisma.ssoProvider.updateMany({
        where: { domain, providerId: { not: providerId } },
        data: { domainVerifiedAt: null, domainSupersededAt: verifiedAt, ...UNVERIFIED_DOMAIN_STATE },
      }),
      this.prisma.ssoProvider.updateMany({
        where: { providerId, domain, domainVerificationToken: verificationToken, domainVerifiedAt: null },
        data: { domainVerifiedAt: verifiedAt, domainSupersededAt: null, ...state },
      }),
    ]);
    return count;
  }

  delete(providerId: string) {
    return this.prisma.ssoProvider.delete({ where: { providerId } });
  }

  /** The accounts go only when the compare-and-swap delete lands; null means the row changed or was deleted since. */
  deleteWithLinkedAccountsIfUnchanged(read: SsoProvider): Promise<SsoProvider | null> {
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.ssoProvider.deleteMany({ where: unchangedSince(read) });
      if (count === 0) return null;
      await tx.account.deleteMany({ where: { providerId: read.providerId } });
      return read;
    });
  }
}
