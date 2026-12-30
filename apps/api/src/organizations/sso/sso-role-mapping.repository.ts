import { Injectable } from '@nestjs/common';
import type { Prisma } from '@repo/database';
import { PrismaClient } from 'src/prisma/prisma.client';
import { storedConfigForwardsClaim } from './organization-sso-provider.writer';

const roleMappingWithRoleNameInclude = {
  internalRole: { select: { id: true, name: true } },
} as const;

export interface SsoDemotionRule {
  defaultRoleId: string | null;
  claimForwarded: boolean;
}

export interface SsoRoleSyncConfig {
  claimName: string | null;
  mappings: { externalValue: string; internalRoleId: string }[];
  demotion: SsoDemotionRule | null;
}

@Injectable()
export class SsoRoleMappingsRepository {
  constructor(private readonly prisma: PrismaClient) {}

  /** Login-time read: claim name + mappings, skipping the mappings query when unconfigured. Accepts
   *  an optional `tx` so a lock holder reads through it instead of a second pooled connection. */
  async findRoleSyncConfig(providerId: string, tx?: Prisma.TransactionClient): Promise<SsoRoleSyncConfig | null> {
    const executor = tx ?? this.prisma;
    const provider = await executor.ssoProvider.findUnique({
      where: { providerId },
      select: { rolesClaimName: true, demoteOnMissingClaim: true, defaultRoleId: true, oidcConfig: true },
    });
    if (!provider) return null;
    if (!provider.rolesClaimName) return { claimName: null, mappings: [], demotion: null };
    const mappings = await executor.ssoRoleMapping.findMany({
      where: { providerId },
      select: { externalValue: true, internalRoleId: true },
    });
    const demotion = provider.demoteOnMissingClaim
      ? {
          defaultRoleId: provider.defaultRoleId,
          claimForwarded: storedConfigForwardsClaim(provider.oidcConfig, provider.rolesClaimName),
        }
      : null;
    return { claimName: provider.rolesClaimName, mappings, demotion };
  }

  findAllForProvider(providerId: string) {
    return this.prisma.ssoRoleMapping.findMany({
      where: { providerId },
      include: roleMappingWithRoleNameInclude,
      orderBy: { externalValue: 'asc' },
    });
  }

  findByIdForProvider(id: string, providerId: string, tx?: Prisma.TransactionClient) {
    return (tx ?? this.prisma).ssoRoleMapping.findFirst({ where: { id, providerId } });
  }

  findByExternalValue(providerId: string, externalValue: string, tx?: Prisma.TransactionClient) {
    return (tx ?? this.prisma).ssoRoleMapping.findUnique({
      where: { providerId_externalValue: { providerId, externalValue } },
    });
  }

  upsert(providerId: string, externalValue: string, internalRoleId: string, tx?: Prisma.TransactionClient) {
    return (tx ?? this.prisma).ssoRoleMapping.upsert({
      where: { providerId_externalValue: { providerId, externalValue } },
      create: { providerId, externalValue, internalRoleId },
      update: { internalRoleId },
      include: roleMappingWithRoleNameInclude,
    });
  }

  delete(id: string, tx?: Prisma.TransactionClient) {
    return (tx ?? this.prisma).ssoRoleMapping.delete({ where: { id } });
  }
}
