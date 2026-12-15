import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import {
  SERVICE_USER_EMPTY_PERMISSIONS_MESSAGE,
  type CreateServiceUserRequest,
  type MintedServiceUserApiKey,
  type MintServiceUserApiKeyRequest,
  type ServiceUser,
  type ServiceUsersQuery,
} from '@repo/api-client';
import { apiKeyScopePermissions, parseApiKeyPermissionScope, SERVICE_USER_ORG_DISABLED_REASON } from '@repo/auth';
import { RbacService, roleBelongsToCatalog } from '@repo/auth/rbac';
import { OrganizationMembershipRole, UserKind, type Prisma } from '@repo/database';
import { paginateQuery, type PaginatedResult } from '@repo/database/pagination';
import { randomUUID } from 'node:crypto';
import { SEEDED_SERVICE_USER_EMAILS } from 'src/common/bootstrap/seed-operator-automation-key';
import { ContextService, type PermissionIntentHandle } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { buildContextEventWrite, type ContextEvent } from 'src/event-log/context-event-write';
import { EventLogService } from 'src/event-log/event-log.service';
import { LoggerService } from 'src/logger/logger.service';
import { MAIN_APP_PERMISSIONS } from 'src/permissions/permissions.constants';
import { PrismaClient } from 'src/prisma/prisma.client';
import { OrganizationApiKeysService } from '../api-keys/organization-api-keys.service';
import { SERVICE_USER_EVENTS } from './organization-service-users.events';
import { serviceUsersPaginationConfig } from './organization-service-users.pagination';
import { requireServiceUserManageSession } from './service-user-manage-session';

const SERVICE_USER_REMOVED_REASON = 'Service user removed';
const SERVICE_USER_ENABLE_REFUSED_MESSAGE =
  'This service user was disabled outside the organization and cannot be enabled here';
const AUTOMATION_USER_REMOVE_REFUSED_MESSAGE = 'A platform-managed service user cannot be removed';
const AUTOMATION_USER_DISABLE_REFUSED_MESSAGE = 'A platform-managed service user cannot be disabled';
const SERVICE_USER_EMAIL_DOMAIN = 'service-users.invalid';

const serviceUserApiKeySelect = {
  id: true,
  name: true,
  start: true,
  expiresAt: true,
  createdAt: true,
  lastRequest: true,
  permissions: true,
} satisfies Prisma.ApiKeySelect;

function serviceUserSelect(organizationId: string) {
  return {
    assignedRole: {
      select: {
        id: true,
        name: true,
        rolePermissions: { select: { permission: { select: { resource: true, action: true } } } },
      },
    },
    user: {
      select: {
        id: true,
        email: true,
        name: true,
        banned: true,
        banReason: true,
        banExpires: true,
        createdAt: true,
        apiKeys: {
          where: { organizationId, enabled: true },
          orderBy: { createdAt: 'desc' },
          select: serviceUserApiKeySelect,
        },
      },
    },
  } satisfies Prisma.MemberSelect;
}

type ServiceUserRow = Prisma.MemberGetPayload<{ select: ReturnType<typeof serviceUserSelect> }>;

@Injectable()
export class OrganizationServiceUsersService {
  constructor(
    private readonly contextService: ContextService,
    private readonly prisma: PrismaClient,
    private readonly rbacService: RbacService,
    private readonly apiKeys: OrganizationApiKeysService,
    private readonly eventLog: EventLogService,
    @Logger(OrganizationServiceUsersService.name) private readonly logger: LoggerService,
  ) {}

  async listServiceUsers(query: ServiceUsersQuery): Promise<PaginatedResult<ServiceUser>> {
    this.contextService.requirePermission('service-user', 'read');
    const organizationId = this.contextService.organizationId;

    const result = await paginateQuery<ServiceUserRow>(this.prisma.member, query, serviceUsersPaginationConfig, {
      where: { organizationId, deletedAt: null, user: { kind: UserKind.Service } },
      select: serviceUserSelect(organizationId),
    });

    return {
      data: result.data.map((row) => this.toServiceUser(row)),
      meta: result.meta,
    };
  }

  async createServiceUser(input: CreateServiceUserRequest): Promise<ServiceUser> {
    const handle = requireServiceUserManageSession(this.contextService);
    const organizationId = this.contextService.organizationId;
    const actorPermissions = this.contextService.permissions;

    const row = await this.rbacService.withOwnerLock(organizationId, async (tx) => {
      const role = await this.rbacService.getRoleById(input.roleId, organizationId, tx);
      this.rbacService.assertRoleAssignableBy(role, actorPermissions, true);

      const user = await tx.user.create({
        data: {
          email: `service+${randomUUID()}@${SERVICE_USER_EMAIL_DOMAIN}`,
          emailVerified: true,
          name: input.name,
          kind: UserKind.Service,
        },
        select: { id: true },
      });
      await tx.member.create({
        data: {
          userId: user.id,
          organizationId,
          role: OrganizationMembershipRole.Member,
          assignedRoleId: role.id,
        },
      });
      await this.recordEvent(tx, {
        ...SERVICE_USER_EVENTS.created,
        targetId: user.id,
        targetLabel: input.name,
        metadata: { roleId: role.id },
      });

      return this.requireServiceUser(tx, user.id, organizationId);
    });
    this.supersede(handle);

    const audit = this.contextService.buildAuditPayload();
    this.logger.log(
      `Service user created id=${row.user.id} org=${organizationId} roleId=${row.assignedRole.id} | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
    );

    return this.toServiceUser(row);
  }

  async disableServiceUser(serviceUserId: string): Promise<ServiceUser> {
    const handle = requireServiceUserManageSession(this.contextService);
    const organizationId = this.contextService.organizationId;

    const { row, changed } = await this.prisma.$transaction(async (tx) => {
      const existing = await this.requireServiceUser(tx, serviceUserId, organizationId);
      if (SEEDED_SERVICE_USER_EMAILS.has(existing.user.email)) {
        throw new ConflictException(AUTOMATION_USER_DISABLE_REFUSED_MESSAGE);
      }
      if (this.rbacService.userIsBanned(existing.user)) {
        return { row: existing, changed: false };
      }
      await tx.user.update({
        where: { id: serviceUserId },
        data: { banned: true, banReason: SERVICE_USER_ORG_DISABLED_REASON, banExpires: null },
      });
      await this.recordEvent(tx, {
        ...SERVICE_USER_EVENTS.disabled,
        targetId: serviceUserId,
        targetLabel: existing.user.name,
      });
      return { row: await this.requireServiceUser(tx, serviceUserId, organizationId), changed: true };
    });
    if (!changed) {
      return this.toServiceUser(row);
    }
    this.supersede(handle);

    const audit = this.contextService.buildAuditPayload();
    this.logger.log(
      `Service user disabled id=${serviceUserId} org=${organizationId} | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
    );

    return this.toServiceUser(row);
  }

  async enableServiceUser(serviceUserId: string): Promise<ServiceUser> {
    const handle = requireServiceUserManageSession(this.contextService);
    const organizationId = this.contextService.organizationId;
    const actorPermissions = this.contextService.permissions;

    const { row, changed } = await this.prisma.$transaction(async (tx) => {
      const existing = await this.requireServiceUser(tx, serviceUserId, organizationId);
      if (!this.rbacService.userIsBanned(existing.user)) {
        return { row: existing, changed: false };
      }
      if (!this.isOrganizationDisabled(existing.user)) {
        throw new ConflictException(SERVICE_USER_ENABLE_REFUSED_MESSAGE);
      }
      // Enabling revives the unexpired keys, so the caller must hold everything the role holds, as at creation.
      const role = await this.rbacService.getRoleById(existing.assignedRole.id, organizationId, tx);
      this.rbacService.assertRoleAssignableBy(role, actorPermissions, true);
      const cleared = await tx.user.updateMany({
        where: { id: serviceUserId, banned: true, banReason: SERVICE_USER_ORG_DISABLED_REASON, banExpires: null },
        data: { banned: false, banReason: null, banExpires: null },
      });
      if (cleared.count === 0) {
        throw new ConflictException(SERVICE_USER_ENABLE_REFUSED_MESSAGE);
      }
      await this.recordEvent(tx, {
        ...SERVICE_USER_EVENTS.enabled,
        targetId: serviceUserId,
        targetLabel: existing.user.name,
      });
      return { row: await this.requireServiceUser(tx, serviceUserId, organizationId), changed: true };
    });
    if (!changed) {
      return this.toServiceUser(row);
    }
    this.supersede(handle);

    const audit = this.contextService.buildAuditPayload();
    this.logger.log(
      `Service user enabled id=${serviceUserId} org=${organizationId} | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
    );

    return this.toServiceUser(row);
  }

  async removeServiceUser(serviceUserId: string): Promise<void> {
    const handle = requireServiceUserManageSession(this.contextService);
    const organizationId = this.contextService.organizationId;

    await this.prisma.$transaction(async (tx) => {
      const existing = await this.requireServiceUser(tx, serviceUserId, organizationId);
      if (SEEDED_SERVICE_USER_EMAILS.has(existing.user.email)) {
        throw new ConflictException(AUTOMATION_USER_REMOVE_REFUSED_MESSAGE);
      }
      const keys = await tx.apiKey.findMany({
        where: { userId: serviceUserId, organizationId },
        select: { id: true },
      });
      await tx.apiKey.deleteMany({ where: { userId: serviceUserId, organizationId } });
      if (
        !this.rbacService.userIsBanned(existing.user) ||
        existing.user.banReason === SERVICE_USER_ORG_DISABLED_REASON
      ) {
        await tx.user.update({
          where: { id: serviceUserId },
          data: { banned: true, banReason: SERVICE_USER_REMOVED_REASON, banExpires: null },
        });
      }
      await tx.member.update({
        where: { userId_organizationId: { userId: serviceUserId, organizationId } },
        data: { deletedAt: new Date() },
      });
      await this.recordEvent(tx, {
        ...SERVICE_USER_EVENTS.removed,
        targetId: serviceUserId,
        targetLabel: existing.user.name,
        metadata: { revokedKeyIds: keys.map(({ id }) => id) },
      });
    });
    this.supersede(handle);

    const audit = this.contextService.buildAuditPayload();
    this.logger.log(
      `Service user removed id=${serviceUserId} org=${organizationId} | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
    );
  }

  async mintServiceUserApiKey(
    serviceUserId: string,
    input: MintServiceUserApiKeyRequest,
  ): Promise<MintedServiceUserApiKey> {
    const handle = requireServiceUserManageSession(this.contextService);
    const organizationId = this.contextService.organizationId;

    const serviceUser = await this.requireServiceUser(this.prisma, serviceUserId, organizationId);
    if (this.rbacService.userIsBanned(serviceUser.user)) {
      throw new BadRequestException('Service user is disabled');
    }

    const permissions = [...new Set(input.permissions)];
    if (permissions.length === 0) {
      throw new BadRequestException(SERVICE_USER_EMPTY_PERMISSIONS_MESSAGE);
    }
    await this.apiKeys.assertScopeGrantableTo(serviceUserId, permissions);

    const result = await this.apiKeys.mintOrganizationApiKey(
      handle,
      { ownerUserId: serviceUserId, name: input.name, expiresIn: input.expiresIn, permissions },
      { ...SERVICE_USER_EVENTS.keyMinted, metadata: { serviceUserId } },
    );
    if (!result.expiresAt) {
      await this.apiKeys.revokeOrganizationApiKey(
        handle,
        { id: result.id, name: result.name ?? null },
        { ...SERVICE_USER_EVENTS.keyRevoked, metadata: { serviceUserId } },
      );
      throw new InternalServerErrorException('The minted service user key has no expiration');
    }

    const audit = this.contextService.buildAuditPayload();
    this.logger.log(
      `Service user API key minted id=${result.id} serviceUserId=${serviceUserId} org=${organizationId} | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
    );

    return {
      id: result.id,
      name: result.name ?? null,
      start: result.start ?? null,
      expiresAt: new Date(result.expiresAt),
      createdAt: new Date(result.createdAt),
      lastRequest: result.lastRequest ? new Date(result.lastRequest) : null,
      key: result.key,
      permissions,
    };
  }

  async revokeServiceUserApiKey(serviceUserId: string, apiKeyId: string): Promise<void> {
    const handle = requireServiceUserManageSession(this.contextService);
    const organizationId = this.contextService.organizationId;

    await this.requireServiceUser(this.prisma, serviceUserId, organizationId);
    const key = await this.prisma.apiKey.findUnique({
      where: { id: apiKeyId, userId: serviceUserId, organizationId },
      select: { id: true, name: true },
    });
    if (!key) {
      throw new NotFoundException('Service user API key not found');
    }

    await this.apiKeys.revokeOrganizationApiKey(handle, key, {
      ...SERVICE_USER_EVENTS.keyRevoked,
      metadata: { serviceUserId },
    });

    const audit = this.contextService.buildAuditPayload();
    this.logger.log(
      `Service user API key revoked id=${apiKeyId} serviceUserId=${serviceUserId} org=${organizationId} | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
    );
  }

  private async requireServiceUser(
    client: Pick<Prisma.TransactionClient, 'member'>,
    serviceUserId: string,
    organizationId: string,
  ): Promise<ServiceUserRow> {
    const row = await client.member.findUnique({
      where: {
        userId_organizationId: { userId: serviceUserId, organizationId },
        deletedAt: null,
        user: { kind: UserKind.Service },
      },
      select: serviceUserSelect(organizationId),
    });
    if (!row) {
      throw new NotFoundException('Service user not found');
    }
    return row;
  }

  private recordEvent(tx: Prisma.TransactionClient, event: ContextEvent): Promise<void> {
    return this.eventLog.recordInTransaction(tx, {
      ...buildContextEventWrite(this.contextService, event),
      durability: 'ATOMIC',
      outcome: 'SUCCEEDED',
    });
  }

  private supersede(handle: PermissionIntentHandle | undefined): void {
    if (handle) this.contextService.finalizeIntents([handle]);
  }

  private isOrganizationDisabled(user: Pick<ServiceUserRow['user'], 'banned' | 'banReason' | 'banExpires'>): boolean {
    return user.banned && user.banReason === SERVICE_USER_ORG_DISABLED_REASON && user.banExpires === null;
  }

  private toServiceUser(row: ServiceUserRow): ServiceUser {
    const disabled = this.rbacService.userIsBanned(row.user);
    const roleVisible = roleBelongsToCatalog(MAIN_APP_PERMISSIONS, row.assignedRole);
    return {
      id: row.user.id,
      name: row.user.name ?? '',
      role: roleVisible ? row.assignedRole.name : 'Managed role',
      roleId: roleVisible ? row.assignedRole.id : null,
      disabled,
      canEnable: disabled && this.isOrganizationDisabled(row.user),
      createdAt: row.user.createdAt,
      apiKeys: row.user.apiKeys.map(({ permissions, ...key }) => ({
        ...key,
        permissions: apiKeyScopePermissions(parseApiKeyPermissionScope(permissions)),
      })),
    };
  }
}
