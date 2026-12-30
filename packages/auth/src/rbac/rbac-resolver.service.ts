import { Inject, Injectable } from '@nestjs/common';
import { PrismaClient, type Prisma } from '@repo/database';
import { RBAC_CONFIG } from './constants';
import type { PermissionAudienceOptions, RbacConfig } from './types';
import { audienceCatalog, isOwnerCapable, normalizePermissionSet, operatorScopeKeys, permissionKey } from './types';

export const PRISMA_CLIENT = 'RBAC_PRISMA_CLIENT';

@Injectable()
export class RbacResolverService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: PrismaClient,
    @Inject(RBAC_CONFIG) private readonly config: RbacConfig,
  ) {}

  async resolveEffectivePermissions(
    roleId: string,
    options?: PermissionAudienceOptions,
    tx?: Prisma.TransactionClient,
  ): Promise<Set<string>> {
    const catalog = this.config.permissions;
    const held = await this.heldKeys(roleId, tx);
    // an owner-capable role holds every operator-scope key with no row for it; the audience view still decides who gets them
    const keys = isOwnerCapable(catalog, held) ? [...held, ...operatorScopeKeys(catalog)] : held;

    return normalizePermissionSet(audienceCatalog(catalog, options), keys);
  }

  /** Whether the role holds an operator-scope key or is owner-capable. A missing or archived role holds none. Reads the stored rows, so it does not depend on the audience that a request resolves with. */
  async holdsOperatorScope(roleId: string): Promise<boolean> {
    const catalog = this.config.permissions;
    const held = await this.heldKeys(roleId);
    const operatorKeys = operatorScopeKeys(catalog);
    return held.some((key) => operatorKeys.has(key)) || isOwnerCapable(catalog, held);
  }

  private async heldKeys(roleId: string, tx?: Prisma.TransactionClient): Promise<string[]> {
    const rolePermissions = await (tx ?? this.prisma).rolePermission.findMany({
      where: { roleId, role: { archivedAt: null } },
      include: { permission: true },
    });
    return rolePermissions.map((rp) => permissionKey(rp.permission.resource, rp.permission.action));
  }
}
