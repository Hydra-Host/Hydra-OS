import { PLUGIN_EVENT_BUS, type PluginEventBus } from '@hydrahost/plugin-sdk';
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { RbacService, rolePermissionKeys } from '@repo/auth/rbac';
import { OrganizationMembershipRole, Prisma, RequestSource } from '@repo/database';
import { domainMatches, resolveMappedRoleEntries, resolveMappedRoleIds } from '@repo/sso';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { buildContextEventWrite } from 'src/event-log/context-event-write';
import { EventLogService } from 'src/event-log/event-log.service';
import { LoggerService } from 'src/logger/logger.service';
import { InviterGrantPolicy } from 'src/organizations/invitations/inviter-grant-policy';
import { OrganizationInvitationsRepository } from 'src/organizations/invitations/organization-invitations.repository';
import { MEMBER_JOINED } from 'src/organizations/invitations/organization-invitations.service';
import { recordMemberRoleChanged } from 'src/organizations/members/member-role-changed-event';
import { OrganizationMembershipsRepository } from 'src/organizations/members/organization-members.repository';
import { OrganizationSsoRepository, type SsoProvisioningRule } from 'src/organizations/sso/organization-sso.repository';
import {
  SsoRoleMappingsRepository,
  type SsoDemotionRule,
  type SsoRoleSyncConfig,
} from 'src/organizations/sso/sso-role-mapping.repository';
import { PrismaClient } from 'src/prisma/prisma.client';

export interface SsoProvisionUserData {
  userId: string;
  email: string;
  providerId: string;
  organizationId: string;
  domain: string;
  claims: Record<string, unknown>;
}

type ResolvedRole = Awaited<ReturnType<RbacService['getRoleById']>>;

@Injectable()
export class SsoProvisioningService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly rbacService: RbacService,
    private readonly memberships: OrganizationMembershipsRepository,
    private readonly invitations: OrganizationInvitationsRepository,
    @Inject(PLUGIN_EVENT_BUS) private readonly eventBus: PluginEventBus,
    @Logger(SsoProvisioningService.name) private readonly logger: LoggerService,
    private readonly roleMappings: SsoRoleMappingsRepository,
    private readonly ssoProviders: OrganizationSsoRepository,
    private readonly eventLog: EventLogService,
    private readonly inviterGrantPolicy: InviterGrantPolicy,
    private readonly contextService: ContextService,
  ) {}

  async provision(data: SsoProvisionUserData): Promise<void> {
    const { userId, organizationId } = data;
    const email = data.email.trim().toLowerCase();

    const existing = await this.memberships.findByUserIdAndOrganizationIdIncludingRemoved(userId, organizationId);
    if (existing && existing.deletedAt === null) {
      this.logger.debug(`SSO login for existing member user=${userId} org=${organizationId}`);
      await this.trySyncRoleOnExistingMember(data);
      return;
    }
    if (existing) {
      this.logger.log(
        `SSO login skipped re-admission of removed member user=${userId} org=${organizationId}; explicit re-invitation required`,
      );
      return;
    }

    const invitation = await this.invitations.findPendingByEmailAndOrganization(email, organizationId);
    if (invitation) {
      // An admin's explicit invitation is a deliberate human decision; never silently override its
      // assigned role with whatever the IdP claim would otherwise resolve to.
      await this.acceptInvitation(invitation, data, email);
      return;
    }

    const emailDomain = email.split('@')[1];
    const rule = await this.ssoProviders.findProvisioningRule(data.providerId);
    if (!rule || !emailDomain || !domainMatches(emailDomain, rule)) {
      this.logger.debug(`SSO login domain mismatch user=${userId} org=${organizationId}; no auto-join`);
      return;
    }

    const memberRoleId = await this.memberships.requireSystemRoleId(OrganizationMembershipRole.Member);
    const created = await this.rbacService.withOwnerLock(organizationId, async (tx) => {
      if (await this.memberships.findByUserIdAndOrganizationIdIncludingRemoved(userId, organizationId, tx)) {
        return null;
      }
      // the pre-lock rule only skips the lock; a save can change the provider before the lock is held
      const freshRule = await this.ssoProviders.findProvisioningRule(data.providerId, tx);
      if (!freshRule || !domainMatches(emailDomain, freshRule)) {
        this.logger.debug(
          `SSO provider rule changed before the lock user=${userId} org=${organizationId}; no auto-join`,
        );
        return null;
      }
      const mappedRoleId = await this.resolveMappedRoleId(data, tx);
      const providerDefaultRoleId = mappedRoleId ? null : freshRule.defaultRoleId;
      const grantedRoleId = providerDefaultRoleId
        ? await this.resolveDefaultRoleId(providerDefaultRoleId, data, tx)
        : mappedRoleId;
      if (providerDefaultRoleId && !grantedRoleId) return null;
      const roleId = grantedRoleId ?? memberRoleId;
      const member = await this.memberships.create(
        organizationId,
        userId,
        OrganizationMembershipRole.Member,
        roleId,
        tx,
      );
      await this.recordMemberJoined(tx, { data, targetId: member.id, roleId });
      if (grantedRoleId) {
        await this.emitRoleChanged(tx, member.id, data, grantedRoleId, {
          initialGrant: true,
          ssoDefaultRole: providerDefaultRoleId !== null,
        });
      }
      return roleId;
    });

    if (created) {
      this.logger.log(`SSO auto-provisioned user=${userId} in org=${organizationId} via domain match role=${created}`);
      await this.emitMemberAdded(organizationId, userId, email);
    }
  }

  private async acceptInvitation(
    invitation: { id: string; assignedRoleId: string; inviterId: string },
    data: SsoProvisionUserData,
    email: string,
  ): Promise<void> {
    const { userId, organizationId } = data;
    const outcome = await this.rbacService.withOwnerLock(organizationId, async (tx) => {
      const role = await this.rbacService.getRoleById(invitation.assignedRoleId, organizationId, tx);
      if (
        !(await this.inviterGrantPolicy.canStillGrant({ inviterId: invitation.inviterId, organizationId }, role, tx))
      ) {
        return 'refused';
      }
      const claimed = await this.invitations.claimPendingAsAccepted(invitation.id, tx);
      if (!claimed) {
        return (await this.memberships.findByUserIdAndOrganizationId(userId, organizationId, tx))
          ? 'concurrent'
          : 'lost';
      }
      await this.memberships.create(organizationId, userId, OrganizationMembershipRole.Member, role.id, tx);
      await this.recordMemberJoined(tx, { data, targetId: invitation.id, roleId: role.id });
      return 'created';
    });

    if (outcome === 'refused') {
      this.logger.warn(
        `SSO invitation ${invitation.id} left pending because its inviter can no longer grant the role user=${userId} org=${organizationId}; sign-in continues without a membership`,
      );
      return;
    }
    if (outcome === 'lost') {
      this.logger.warn(
        `SSO invitation ${invitation.id} claimed concurrently without a membership user=${userId} org=${organizationId}; sign-in continues`,
      );
      return;
    }
    if (outcome === 'created') {
      this.logger.log(`SSO claimed invitation ${invitation.id} user=${userId} org=${organizationId}`);
      await this.emitMemberAdded(organizationId, userId, email);
    }
  }

  /** Skips the owner-management lock when a pre-lock read (benign stale-read TOCTOU) shows no pending
   *  role change; otherwise re-reads the member and resolves the role on a fresh in-lock read, so a stale snapshot can't bypass the owner guard. */
  private async trySyncRoleOnExistingMember(data: SsoProvisionUserData): Promise<void> {
    const syncConfig = await this.roleMappings.findRoleSyncConfig(data.providerId);
    if (!syncConfig?.claimName) return;
    const hasMappedValue = resolveMappedRoleIds(data.claims, syncConfig.claimName, syncConfig.mappings).length > 0;
    const demotion = hasMappedValue ? null : this.demotionRuleOf(syncConfig);
    if (!hasMappedValue && !demotion) return;

    if (this.outsideExactDomain(await this.ssoProviders.findProvisioningRule(data.providerId), data)) return;

    const update = await this.rbacService.withOwnerLock(data.organizationId, async (tx) => {
      const fresh = await this.memberships.findByUserIdAndOrganizationIdIncludingRemoved(
        data.userId,
        data.organizationId,
        tx,
      );
      if (!fresh || fresh.deletedAt !== null) {
        this.logger.warn(
          `SSO role-claim re-sync found no live membership under lock for user=${data.userId} org=${data.organizationId}; skipping`,
        );
        return null;
      }
      let currentRole: ResolvedRole;
      try {
        currentRole = await this.rbacService.getRoleById(fresh.assignedRoleId, data.organizationId, tx);
      } catch (error) {
        if (error instanceof NotFoundException) {
          this.logger.warn(
            `SSO role-claim re-sync skipped member with an unavailable current role user=${data.userId} org=${data.organizationId}`,
          );
          return null;
        }
        throw error;
      }
      if (currentRole.isOwnerCapable) {
        this.logger.warn(
          `SSO role-claim re-sync skipped owner-capable member user=${data.userId} org=${data.organizationId}`,
        );
        return null;
      }
      const mappedRoleId = await this.resolveMappedRoleId(data, tx);
      if (mappedRoleId) {
        if (mappedRoleId === fresh.assignedRoleId) return null;
        await this.memberships.updateAssignedRole(fresh.id, mappedRoleId, tx);
        await this.emitRoleChanged(tx, fresh.id, data, mappedRoleId, { previousRoleId: fresh.assignedRoleId });
        return { roleId: mappedRoleId, demoted: false };
      }
      const lockedConfig = await this.roleMappings.findRoleSyncConfig(data.providerId, tx);
      const demotion = lockedConfig ? this.demotionRuleOf(lockedConfig) : null;
      if (!demotion) return null;
      // the pre-lock rule only skips the lock; a save can make the provider exact before the lock is held
      const lockedRule = await this.ssoProviders.findProvisioningRule(data.providerId, tx);
      if (this.outsideExactDomain(lockedRule, data)) return null;
      // after each skip above, so a member whom demotion cannot change never causes a refused sign-in
      if (demotion.defaultRoleId === fresh.assignedRoleId) return null;
      this.assertClaimForwarded(demotion, data);
      const demotionRoleId = await this.resolveDemotionRoleId(demotion, data, tx);
      await this.memberships.updateAssignedRole(fresh.id, demotionRoleId, tx);
      await this.emitRoleChanged(tx, fresh.id, data, demotionRoleId, {
        previousRoleId: fresh.assignedRoleId,
        demotedOnMissingClaim: true,
      });
      return { roleId: demotionRoleId, demoted: true };
    });

    if (update?.demoted) {
      this.logger.log(
        `SSO demotion moved user=${data.userId} org=${data.organizationId} to the default role=${update.roleId}`,
      );
    } else if (update) {
      this.logger.log(
        `SSO role-claim re-sync updated user=${data.userId} org=${data.organizationId} to role=${update.roleId}`,
      );
    }
  }

  /** An exact provider does not lock the role of a member outside its domain, so the sync leaves that role alone. */
  private outsideExactDomain(rule: SsoProvisioningRule | null, data: SsoProvisionUserData): boolean {
    if (!rule?.exactDomain) return false;
    const emailDomain = data.email.trim().toLowerCase().split('@')[1];
    return !emailDomain || !domainMatches(emailDomain, rule);
  }

  /** Demotion applies only while the provider has a mapping, so a claim name alone demotes nobody. */
  private demotionRuleOf(config: SsoRoleSyncConfig): SsoDemotionRule | null {
    return config.mappings.length > 0 ? config.demotion : null;
  }

  // a config that does not forward the claim makes each sign-in look like a missing claim
  private assertClaimForwarded(rule: SsoDemotionRule, data: SsoProvisionUserData): void {
    if (rule.claimForwarded) return;
    throw this.demotionRefusal(
      data,
      `the stored config of provider=${data.providerId} does not forward the roles claim`,
    );
  }

  private demotionRefusal(data: SsoProvisionUserData, reason: string): Error {
    return new Error(`SSO demotion cannot run for user=${data.userId} org=${data.organizationId}: ${reason}`);
  }

  /** Throws when the target is unusable: a demotion that cannot run is an error, never a skip. */
  private async resolveDemotionRoleId(
    rule: SsoDemotionRule,
    data: SsoProvisionUserData,
    tx: Prisma.TransactionClient,
  ): Promise<string> {
    const { defaultRoleId } = rule;
    if (!defaultRoleId) {
      throw this.demotionRefusal(data, `provider=${data.providerId} has no default role`);
    }
    const problem = await this.defaultRoleProblem(defaultRoleId, data.organizationId, tx);
    if (problem) {
      throw this.demotionRefusal(
        data,
        `the default role=${defaultRoleId} of provider=${data.providerId} is ${problem}`,
      );
    }
    return defaultRoleId;
  }

  /** Why the default role cannot be granted, or null when it can. */
  private async defaultRoleProblem(
    defaultRoleId: string,
    organizationId: string,
    tx: Prisma.TransactionClient,
  ): Promise<'unavailable' | 'owner-capable' | null> {
    try {
      const role = await this.rbacService.getRoleById(defaultRoleId, organizationId, tx);
      return role.isOwnerCapable ? 'owner-capable' : null;
    } catch (error) {
      if (error instanceof NotFoundException) return 'unavailable';
      throw error;
    }
  }

  /** The sign-in callback has no request identity, so the actor is built from the joining user; the request
   *  fields and id still come from the callback's request store. A claimed invitation targets the invitation, as the manual accept does; an auto-join targets the new membership. */
  private async recordMemberJoined(
    tx: Prisma.TransactionClient,
    event: { data: SsoProvisionUserData; targetId: string; roleId: string },
  ): Promise<void> {
    const { data } = event;
    const email = data.email.trim().toLowerCase();
    await this.eventLog.recordInTransaction(tx, {
      ...buildContextEventWrite(
        {
          organizationId: data.organizationId,
          requestId: this.contextService.requestId,
          actorFields: () => ({
            actorType: RequestSource.UI,
            actorId: data.userId,
            actorLabel: email,
            apiKeyId: null,
            apiKeyLabel: null,
          }),
          requestFields: () => this.contextService.requestFields(),
        },
        {
          ...MEMBER_JOINED,
          targetId: event.targetId,
          targetLabel: email,
          metadata: { via: 'sso', providerId: data.providerId, assignedRoleId: event.roleId },
        },
      ),
      durability: 'ATOMIC',
      outcome: 'SUCCEEDED',
    });
  }

  /** Delegates to the shared member-role-changed writer, pinned to a SYSTEM actor because the IdP claim, not the
   *  signing-in user, decides the role, plus the SSO provider id that drove the change. */
  private async emitRoleChanged(
    tx: Prisma.TransactionClient,
    membershipId: string,
    data: SsoProvisionUserData,
    roleId: string,
    options: {
      previousRoleId?: string;
      initialGrant?: boolean;
      ssoDefaultRole?: boolean;
      demotedOnMissingClaim?: boolean;
    } = {},
  ): Promise<void> {
    await recordMemberRoleChanged(this.eventLog, tx, {
      organizationId: data.organizationId,
      membershipId,
      roleId,
      previousRoleId: options.previousRoleId,
      actor: { actorType: 'SYSTEM', actorId: null, actorLabel: null },
      requestId: null,
      metadata: {
        ssoProviderId: data.providerId,
        ...(options.initialGrant ? { initialGrant: true } : {}),
        ...(options.ssoDefaultRole ? { ssoDefaultRole: true } : {}),
        ...(options.demotedOnMissingClaim ? { demotedOnMissingClaim: true } : {}),
      },
    });
  }

  /** Null means no membership: a default role can hold fewer rights than Member, so Member is never the fallback. */
  private async resolveDefaultRoleId(
    defaultRoleId: string,
    data: SsoProvisionUserData,
    tx: Prisma.TransactionClient,
  ): Promise<string | null> {
    const problem = await this.defaultRoleProblem(defaultRoleId, data.organizationId, tx);
    if (!problem) return defaultRoleId;
    this.logger.warn(
      problem === 'unavailable'
        ? `SSO default role=${defaultRoleId} of provider=${data.providerId} is unavailable in org=${data.organizationId}; no auto-join`
        : `SSO default role=${defaultRoleId} of provider=${data.providerId} is owner-capable; no auto-join`,
    );
    return null;
  }

  /** Resolves the mapped role for these claims (null = nothing to apply: unconfigured, no match, or
   *  no candidate role available). Ties go to most permissions held. */
  private async resolveMappedRoleId(data: SsoProvisionUserData, tx: Prisma.TransactionClient): Promise<string | null> {
    const { providerId, organizationId, claims } = data;
    const config = await this.roleMappings.findRoleSyncConfig(providerId, tx);
    if (!config) return null;

    const resolvedEntries = resolveMappedRoleEntries(claims, config.claimName, config.mappings);
    if (resolvedEntries.length === 0) return null;

    // First wins: several external values can map to the same internal role, so a reverse lookup
    // from the winning role id could record a value this login never actually presented.
    const presentedValueByInternalRoleId = new Map<string, string>();
    for (const entry of resolvedEntries) {
      if (!presentedValueByInternalRoleId.has(entry.internalRoleId)) {
        presentedValueByInternalRoleId.set(entry.internalRoleId, entry.externalValue);
      }
    }
    const candidateIds = [...presentedValueByInternalRoleId.keys()];

    const candidates: ResolvedRole[] = [];
    for (const roleId of candidateIds) {
      try {
        candidates.push(await this.rbacService.getRoleById(roleId, organizationId, tx));
      } catch (error) {
        if (error instanceof NotFoundException) {
          this.logger.warn(
            `SSO role mapping for org=${organizationId} points at an unavailable role=${roleId}; ignoring this candidate`,
          );
          continue;
        }
        throw error;
      }
    }

    if (candidates.length === 0) return null;

    const eligible =
      candidates.some((role) => role.isOwnerCapable) && (await this.userIsBanned(data.userId, tx))
        ? candidates.filter((role) => !role.isOwnerCapable)
        : candidates;
    if (eligible.length < candidates.length) {
      this.logger.warn(
        `SSO role mapping skipped owner-capable role for banned user=${data.userId} org=${organizationId}`,
      );
    }
    if (eligible.length === 0) return null;

    const winner = eligible.reduce((highest, role) => (this.isHigherPrivilege(role, highest) ? role : highest));
    this.recordRoleSyncDiagnostic(providerId, winner.id, presentedValueByInternalRoleId.get(winner.id) ?? null);
    return winner.id;
  }

  /** Best-effort "a claim value successfully resolved to a mapped role" signal, purely diagnostic —
   *  never awaited by the sign-in path and never lets a write failure affect it. Last-write-wins. */
  private recordRoleSyncDiagnostic(providerId: string, resolvedRoleId: string, claimValue: string | null): void {
    void this.ssoProviders
      .recordRoleSyncDiagnostic(providerId, { claimValue, resolvedRoleId, verifiedAt: new Date() })
      .catch((error: unknown) => {
        this.logger.error(
          `Failed to record SSO role-sync diagnostic for provider ${providerId}: ${getErrorMessage(error)}`,
        );
      });
  }

  private async userIsBanned(userId: string, tx: Prisma.TransactionClient): Promise<boolean> {
    const user = await tx.user.findUnique({ where: { id: userId }, select: { banned: true, banExpires: true } });
    return user !== null && this.rbacService.userIsBanned(user);
  }

  private isHigherPrivilege(candidate: ResolvedRole, current: ResolvedRole): boolean {
    const candidatePermissionCount = rolePermissionKeys(candidate).length;
    const currentPermissionCount = rolePermissionKeys(current).length;
    if (candidatePermissionCount !== currentPermissionCount) return candidatePermissionCount > currentPermissionCount;
    return candidate.id < current.id;
  }

  private async emitMemberAdded(organizationId: string, userId: string, email: string): Promise<void> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { firstName: true, lastName: true },
    });
    this.eventBus.emit('member.added', {
      organizationId,
      userId,
      email,
      firstName: user?.firstName ?? '',
      lastName: user?.lastName ?? '',
      role: OrganizationMembershipRole.Member,
    });
  }
}
