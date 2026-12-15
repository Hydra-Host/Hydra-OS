import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  API_KEY_EMPTY_PERMISSIONS_CREATE_MESSAGE,
  API_KEY_EMPTY_PERMISSIONS_UPDATE_MESSAGE,
  type ApiKeyWithCreator,
  type CreatedApiKey,
} from '@repo/api-client';
import {
  AuthClient,
  isGrantableApiKeyPermission as isDelegableApiKeyPermission,
  mintApiKeyWithOrgScope,
  parseApiKeyPermissionScope,
  permissionKeysToRecord,
  type MintedApiKey,
} from '@repo/auth';
import {
  normalizePermissionSet,
  RbacResolverService,
  roleBelongsToCatalog,
  type RolePermissionSource,
} from '@repo/auth/rbac';
import { UserKind } from '@repo/database';
import { PaginatedResult, paginateQuery, PaginationQuery } from '@repo/database/pagination';
import { AuthType } from 'src/auth/identity-context';
import {
  apiKeyAudienceFacts,
  OperatorAudienceService,
  type OperatorScopeGrant,
} from 'src/common/authz/operator-audience';
import { ContextService, type PermissionIntentHandle } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { buildContextEventWrite, type ContextEvent } from 'src/event-log/context-event-write';
import { EventLogService } from 'src/event-log/event-log.service';
import type { EventLogMetadata, EventLogWrite } from 'src/event-log/event-log.types';
import { LoggerService } from 'src/logger/logger.service';
import { MAIN_APP_PERMISSIONS } from 'src/permissions/permissions.constants';
import { PrismaClient } from 'src/prisma/prisma.client';
import { requireServiceUserManageSession } from '../service-users/service-user-manage-session';
import { apiKeysPaginationConfig } from './organization-api-keys.pagination';

const API_KEY_CREATED = { resource: 'api-key', action: 'created', actionKey: 'api-key.created' };
const API_KEY_SCOPE_CHANGED = { resource: 'api-key', action: 'scope-changed', actionKey: 'api-key.scope-changed' };
const API_KEY_REVOKED = { resource: 'api-key', action: 'revoked', actionKey: 'api-key.revoked' };

const SERVICE_USER_KEY_INHERIT_MESSAGE =
  "A service user's API key always has an explicit scope. Select at least one permission.";

export type ApiKeyLifecycleEvent = Omit<ContextEvent, 'targetId' | 'targetLabel'>;

export interface MintOrganizationApiKeyInput {
  ownerUserId: string;
  name: string;
  expiresIn: number | undefined;
  permissions: string[] | null;
  headers?: Record<string, string>;
}

function displayRole(role: ({ name: string } & RolePermissionSource) | null | undefined): string {
  if (!role) return 'Member';
  return roleBelongsToCatalog(MAIN_APP_PERMISSIONS, role) ? role.name : 'Managed role';
}

/** An explicit empty scope used to collapse to "inherit", which silently handed a key every permission
 *  its owner holds. Absent (create) and null (update) are the only ways to ask for inheritance. */
function assertNonEmptyScope(permissions: string[] | null | undefined, emptyMessage: string): string[] | null {
  if (permissions == null) return null;
  if (permissions.length === 0) throw new BadRequestException(emptyMessage);
  return permissions;
}

function publicApiKeyPermissions(value: string | null): string[] | null {
  const scope = parseApiKeyPermissionScope(value);
  if (scope.kind === 'inherit') return null;
  if (scope.kind === 'malformed') return [];
  return Array.from(normalizePermissionSet(MAIN_APP_PERMISSIONS, scope.permissions));
}

@Injectable()
export class OrganizationApiKeysService {
  constructor(
    private readonly contextService: ContextService,
    private readonly prisma: PrismaClient,
    @Inject('AUTH_CLIENT') private readonly authClient: AuthClient,
    private readonly rbacResolver: RbacResolverService,
    @Inject(OperatorAudienceService)
    private readonly operatorAudience: Pick<OperatorAudienceService, 'resolvesOperatorScope'>,
    private readonly eventLog: EventLogService,
    @Logger(OrganizationApiKeysService.name) private readonly logger: LoggerService,
  ) {}

  async listApiKeys(query: PaginationQuery): Promise<PaginatedResult<ApiKeyWithCreator>> {
    this.contextService.requirePermission('api-key', 'read');
    const organizationId = this.contextService.organizationId;

    const result = await paginateQuery(this.prisma.apiKey, query, apiKeysPaginationConfig, {
      where: {
        organizationId,
        enabled: true,
      },
      include: {
        user: {
          select: {
            name: true,
            email: true,
            members: {
              where: { organizationId },
              select: {
                assignedRole: {
                  select: {
                    name: true,
                    rolePermissions: {
                      select: { permission: { select: { resource: true, action: true } } },
                    },
                  },
                },
              },
              take: 1,
            },
          },
        },
      },
    });

    const mappedData = result.data.map((key: any) => ({
      id: key.id,
      name: key.name,
      start: key.start,
      prefix: key.prefix,
      userId: key.userId,
      organizationId: key.organizationId,
      role: displayRole(key.user.members[0]?.assignedRole),
      enabled: key.enabled,
      expiresAt: key.expiresAt,
      createdAt: key.createdAt,
      updatedAt: key.updatedAt,
      requestCount: key.requestCount,
      remaining: key.remaining,
      lastRequest: key.lastRequest,
      metadata: key.metadata,
      permissions: publicApiKeyPermissions(key.permissions),
      createdByName: key.user.name,
      createdByEmail: key.user.email,
    }));

    return {
      data: mappedData,
      meta: result.meta,
    };
  }

  async getApiKey(apiKeyId: string): Promise<ApiKeyWithCreator> {
    this.contextService.requirePermission('api-key', 'read');
    return this.loadApiKeyWithCreator(apiKeyId, { enabledOnly: true });
  }

  private async loadApiKeyWithCreator(apiKeyId: string, opts: { enabledOnly: boolean }): Promise<ApiKeyWithCreator> {
    const organizationId = this.contextService.organizationId;

    const key = await this.prisma.apiKey.findUnique({
      where: {
        id: apiKeyId,
        organizationId,
        ...(opts.enabledOnly ? { enabled: true } : {}),
      },
      include: {
        user: {
          select: {
            name: true,
            email: true,
            members: {
              where: { organizationId },
              select: {
                assignedRole: {
                  select: {
                    name: true,
                    rolePermissions: {
                      select: { permission: { select: { resource: true, action: true } } },
                    },
                  },
                },
              },
              take: 1,
            },
          },
        },
      },
    });

    if (!key) {
      throw new NotFoundException('API key not found');
    }

    return {
      id: key.id,
      name: key.name,
      start: key.start,
      prefix: key.prefix,
      userId: key.userId,
      organizationId: key.organizationId,
      role: displayRole(key.user.members[0]?.assignedRole),
      enabled: key.enabled,
      expiresAt: key.expiresAt,
      createdAt: key.createdAt,
      updatedAt: key.updatedAt,
      requestCount: key.requestCount,
      remaining: key.remaining,
      lastRequest: key.lastRequest,
      metadata: key.metadata,
      permissions: publicApiKeyPermissions(key.permissions),
      createdByName: key.user.name,
      createdByEmail: key.user.email,
    };
  }

  async createApiKey(
    headers: Record<string, string>,
    data: { name: string; expiresIn?: number; permissions?: string[] },
  ): Promise<CreatedApiKey> {
    const handle = this.contextService.requirePermission('api-key', 'create');

    const organizationId = this.contextService.organizationId;

    const permissions = assertNonEmptyScope(data.permissions, API_KEY_EMPTY_PERMISSIONS_CREATE_MESSAGE);
    if (permissions) {
      await this.assertScopeGrantableTo(this.contextService.userId, permissions);
    }

    // The legacy enum on the context is not updated by role assignments, so derive the role as the reads do.
    // Resolved before the Better Auth write so a failed lookup cannot leave a created key behind a 500.
    const ownerMember = await this.prisma.member.findUnique({
      where: { userId_organizationId: { userId: this.contextService.userId, organizationId } },
      select: {
        assignedRole: {
          select: {
            name: true,
            rolePermissions: { select: { permission: { select: { resource: true, action: true } } } },
          },
        },
      },
    });
    const role = displayRole(ownerMember?.assignedRole);

    const result = await this.mintOrganizationApiKey(
      handle,
      {
        ownerUserId: this.contextService.userId,
        name: data.name,
        expiresIn: data.expiresIn,
        permissions,
        headers,
      },
      API_KEY_CREATED,
    );

    const user = this.contextService.user;

    // Audit key id + name only, NEVER the plaintext key.
    const audit = this.contextService.buildAuditPayload();
    this.logger.log(
      `API key created id=${result.id} name=${result.name ?? '(unnamed)'} org=${organizationId} | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
    );

    return {
      id: result.id,
      name: result.name ?? null,
      start: result.start ?? null,
      prefix: result.prefix ?? null,
      key: result.key,
      userId: result.referenceId,
      organizationId,
      role,
      enabled: result.enabled,
      expiresAt: result.expiresAt ? new Date(result.expiresAt) : null,
      createdAt: new Date(result.createdAt),
      updatedAt: new Date(result.updatedAt),
      requestCount: result.requestCount,
      remaining: result.remaining ?? null,
      lastRequest: result.lastRequest ? new Date(result.lastRequest) : null,
      metadata: result.metadata ? JSON.stringify(result.metadata) : null,
      permissions,
      createdByName: user.name,
      createdByEmail: user.email,
    };
  }

  async assertScopeGrantableTo(ownerUserId: string, permissions: string[]): Promise<void> {
    this.assertPermissionsWithinActor(permissions);
    this.assertDelegablePermissions(permissions);
    await this.assertPermissionsWithinOwner(ownerUserId, this.contextService.organizationId, permissions);
  }

  async mintOrganizationApiKey(
    handle: PermissionIntentHandle | undefined,
    input: MintOrganizationApiKeyInput,
    event: ApiKeyLifecycleEvent,
  ): Promise<MintedApiKey> {
    const organizationId = this.contextService.organizationId;
    const operatorScopeGranted = this.operatorScopeGrantOfCaller();

    const result = await mintApiKeyWithOrgScope({
      authClient: this.authClient,
      prisma: this.prisma,
      logger: this.logger,
      organizationId,
      operatorScopeGranted,
      logLabel: 'API key',
      headers: input.headers,
      body: {
        name: input.name,
        expiresIn: input.expiresIn === undefined ? undefined : input.expiresIn / 1000,
        metadata: { organizationId },
        userId: input.ownerUserId,
        ...(input.permissions ? { permissions: permissionKeysToRecord(input.permissions) } : {}),
      },
    });

    if (!result) {
      throw new HttpException('Failed to create API key', HttpStatus.BAD_REQUEST);
    }

    await this.recordPostCommit(handle, {
      ...event,
      targetId: result.id,
      targetLabel: result.name ?? null,
      metadata: { ...event.metadata, ...this.scopeMetadata(input.permissions, operatorScopeGranted) },
    });

    return result;
  }

  async revokeOrganizationApiKey(
    handle: PermissionIntentHandle | undefined,
    key: { id: string; name: string | null },
    event: ApiKeyLifecycleEvent,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.apiKey.delete({ where: { id: key.id } });
      await this.eventLog.recordInTransaction(tx, {
        ...buildContextEventWrite(this.contextService, { ...event, targetId: key.id, targetLabel: key.name }),
        durability: 'ATOMIC',
        outcome: 'SUCCEEDED',
      });
    });
    this.supersede(handle);
  }

  async updateApiKey(apiKeyId: string, permissions: string[] | null): Promise<ApiKeyWithCreator> {
    const organizationId = this.contextService.organizationId;

    const key = await this.prisma.apiKey.findUnique({
      where: { id: apiKeyId, organizationId },
      select: { userId: true, name: true, operatorScopeGranted: true, user: { select: { kind: true } } },
    });
    if (!key) {
      throw new NotFoundException('API key not found');
    }

    const handle = this.assertCanManageKey(key.userId, key.user.kind, 'update');
    const ownedByServiceUser = key.user.kind === UserKind.Service;
    const requestedPermissions = assertNonEmptyScope(permissions, API_KEY_EMPTY_PERMISSIONS_UPDATE_MESSAGE);
    if (!requestedPermissions && ownedByServiceUser) {
      throw new BadRequestException(SERVICE_USER_KEY_INHERIT_MESSAGE);
    }
    if (requestedPermissions) {
      if (ownedByServiceUser || key.userId === this.contextService.userId) {
        this.assertPermissionsWithinActor(requestedPermissions);
      }
      this.assertDelegablePermissions(requestedPermissions);
      await this.assertPermissionsWithinOwner(key.userId, organizationId, requestedPermissions);
    }

    const operatorScopeGranted = this.operatorScopeGrantOfCaller();
    // fail closed: the grant is cleared before the scope write, and set only after it
    if (!operatorScopeGranted) await this.writeOperatorScopeGrant(apiKeyId, key.operatorScopeGranted, false);
    // no event records a failed scope write, so the log is the only trace of a grant that stays cleared
    const warnGrantClearedWithNoScopeChange = (): void => {
      if (operatorScopeGranted) return;
      this.logger.warn(
        `API key operator scope grant stays cleared after a failed scope write id=${apiKeyId} org=${organizationId}`,
      );
    };

    const updateResult = await this.authClient.api
      .updateApiKey({
        body: {
          keyId: apiKeyId,
          userId: key.userId,
          permissions: requestedPermissions ? permissionKeysToRecord(requestedPermissions) : {},
        },
      })
      .catch((error: unknown) => {
        warnGrantClearedWithNoScopeChange();
        throw error;
      });

    if (!updateResult) {
      warnGrantClearedWithNoScopeChange();
      throw new HttpException('Failed to update API key', HttpStatus.BAD_REQUEST);
    }
    const recordScopeChanged = (storedGrant: OperatorScopeGrant): Promise<void> =>
      this.recordPostCommit(handle, {
        ...API_KEY_SCOPE_CHANGED,
        targetId: apiKeyId,
        targetLabel: key.name,
        metadata: this.scopeMetadata(requestedPermissions, storedGrant),
      });
    if (operatorScopeGranted) {
      try {
        await this.writeOperatorScopeGrant(apiKeyId, key.operatorScopeGranted, true);
      } catch (error) {
        // the scope change is stored, so its event is recorded with the grant that the key keeps
        await recordScopeChanged(key.operatorScopeGranted);
        throw error;
      }
    }

    await recordScopeChanged(operatorScopeGranted);

    // Skip getApiKey's gates: a disabled key's scope is still editable, and failing here would 403/404 a persisted change.
    return this.loadApiKeyWithCreator(apiKeyId, { enabledOnly: false });
  }

  /** The grant that a create or a scope change of this caller stores. Never a value from a request body. */
  private operatorScopeGrantOfCaller(): boolean {
    return this.contextService.isOperatorAudience;
  }

  private async writeOperatorScopeGrant(
    apiKeyId: string,
    previous: OperatorScopeGrant,
    operatorScopeGranted: boolean,
  ): Promise<void> {
    await this.prisma.apiKey.update({ where: { id: apiKeyId }, data: { operatorScopeGranted } });
    const audit = this.contextService.buildAuditPayload();
    this.logger.log(
      `API key operator scope grant ${String(previous)} -> ${String(operatorScopeGranted)} id=${apiKeyId} org=${this.contextService.organizationId} | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
    );
  }

  private assertCanManageKey(
    ownerUserId: string,
    ownerKind: UserKind,
    action: 'update' | 'delete',
  ): PermissionIntentHandle | undefined {
    if (ownerKind === UserKind.Service) {
      return requireServiceUserManageSession(this.contextService);
    }
    // API-key auth sets userId to the key owner, so same-owner is not proof of a session.
    if (
      ownerUserId === this.contextService.userId &&
      this.contextService.requireIdentity.authType !== AuthType.ApiKey
    ) {
      return this.contextService.pushIntent('api-key', action, false);
    }
    return this.contextService.requirePermission('api-key', action);
  }

  /** The Better Auth write has already committed, so the handle is finalized only once the row lands: a crash
   *  between the two loses it, and throwing would answer a live key with a 500 instead of letting tier 2 record. */
  private async recordPostCommit(handle: PermissionIntentHandle | undefined, event: ContextEvent): Promise<void> {
    const write: EventLogWrite = {
      ...buildContextEventWrite(this.contextService, event),
      durability: 'POST_COMMIT',
      outcome: 'SUCCEEDED',
    };
    try {
      await this.eventLog.record(write);
      this.supersede(handle);
    } catch (error) {
      this.logger.error(
        `Failed to persist event ${write.actionKey} for organization ${write.organizationId}: ${getErrorMessage(error)}`,
      );
    }
  }

  private supersede(handle: PermissionIntentHandle | undefined): void {
    if (handle) this.contextService.finalizeIntents([handle]);
  }

  private scopeMetadata(permissions: string[] | null, operatorScopeGranted: OperatorScopeGrant): EventLogMetadata {
    return permissions
      ? { scope: 'explicit', grantedKeys: [...permissions].sort(), operatorScopeGranted }
      : { scope: 'inherit', operatorScopeGranted };
  }

  // A key's scope can never exceed the caller's own; reject up front rather than let the guard silently narrow at runtime.
  private assertPermissionsWithinActor(permissions: string[]): void {
    const actorPermissions = this.contextService.permissions;
    const escalated = permissions.filter((permission) => !actorPermissions.has(permission));
    if (escalated.length > 0) {
      throw new ForbiddenException(`Cannot grant permissions you do not hold: ${escalated.join(', ')}`);
    }
  }

  private assertDelegablePermissions(permissions: string[]): void {
    const forbidden = permissions.filter((permission) => !isDelegableApiKeyPermission(permission));
    if (forbidden.length > 0) {
      throw new ForbiddenException(`Cannot delegate API-key lifecycle or owner permissions: ${forbidden.join(', ')}`);
    }
  }

  // Caps a key at its OWNER's live permissions (fails closed: no membership/role resolves to the empty set).
  private async assertPermissionsWithinOwner(
    ownerUserId: string,
    organizationId: string,
    permissions: string[],
  ): Promise<void> {
    const ownerPermissions = await this.resolveOwnerPermissions(ownerUserId, organizationId);
    const beyondOwner = permissions.filter((permission) => !ownerPermissions.has(permission));
    if (beyondOwner.length > 0) {
      throw new ForbiddenException(`Cannot grant permissions the key owner does not hold: ${beyondOwner.join(', ')}`);
    }
  }

  private async resolveOwnerPermissions(ownerUserId: string, organizationId: string): Promise<ReadonlySet<string>> {
    // the facts of a request with the key on this hostname, which a session caller's own facts can exceed
    const operatorAudience = this.operatorAudience.resolvesOperatorScope(
      apiKeyAudienceFacts(this.contextService.organization, ownerUserId, this.contextService.onStaffHost),
      // the grant that this create or scope change writes to the key
      this.operatorScopeGrantOfCaller(),
    );
    // the permissions of a key caller follow the grant of that key, which the new scope does not get
    const sessionCaller = this.contextService.requireIdentity.authType === AuthType.Session;
    if (
      sessionCaller &&
      ownerUserId === this.contextService.userId &&
      operatorAudience === this.contextService.isOperatorAudience
    ) {
      return this.contextService.permissions;
    }
    const ownerMember = await this.prisma.member.findFirst({
      where: { userId: ownerUserId, organizationId, deletedAt: null },
      select: { assignedRoleId: true },
    });
    return ownerMember
      ? await this.rbacResolver.resolveEffectivePermissions(ownerMember.assignedRoleId, { operatorAudience })
      : new Set<string>();
  }

  async deleteApiKey(apiKeyId: string): Promise<{ success: boolean }> {
    const organizationId = this.contextService.organizationId;

    const key = await this.prisma.apiKey.findUnique({
      where: {
        id: apiKeyId,
        organizationId,
      },
      select: { userId: true, name: true, user: { select: { kind: true } } },
    });

    if (!key) {
      throw new NotFoundException('API key not found');
    }

    const handle = this.assertCanManageKey(key.userId, key.user.kind, 'delete');

    await this.revokeOrganizationApiKey(handle, { id: apiKeyId, name: key.name }, API_KEY_REVOKED);

    const audit = this.contextService.buildAuditPayload();
    this.logger.log(
      `API key deleted id=${apiKeyId} org=${organizationId} | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
    );

    return { success: true };
  }
}
