import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { conflictOnUniqueViolation } from '@repo/active-record';
import { GatewayListQuery } from '@repo/api-client';
import { Prisma } from '@repo/database';
import { paginateQuery } from '@repo/database/pagination';
import { PrismaClient } from 'src/prisma/prisma.client';
import { gatewayPaginationConfig } from './gateway.pagination';

export interface CreateGatewayInput {
  gatewayIpId: string;
  prefixId: string;
  vrfId?: string | null;
  routingPriority?: number | null;
}

export interface UpdateGatewayInput {
  gatewayIpId?: string;
  prefixId?: string;
  vrfId?: string | null;
  routingPriority?: number | null;
}

const gatewayInclude = {
  gatewayIp: { select: { id: true, address: true } },
  vrf: { select: { id: true, name: true } },
} satisfies Prisma.GatewayInclude;

type GatewayRow = Prisma.GatewayGetPayload<{ include: typeof gatewayInclude }>;

const gatewayConflictMessage = ({
  prefixId,
  gatewayIpId,
  vrfId,
}: {
  prefixId: string;
  gatewayIpId: string;
  vrfId: string | null;
}): string =>
  `Prefix ${prefixId} already has a gateway for IP address ${gatewayIpId} ${vrfId ? `in VRF ${vrfId}` : 'with no VRF'}`;

interface PrefixSummary {
  id: string;
  prefix: string;
}

@Injectable()
export class GatewayRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async list(query: GatewayListQuery, organizationId: string | null) {
    const where: Prisma.GatewayWhereInput = organizationId !== null ? { prefix: { organizationId } } : {};
    const page = await paginateQuery<GatewayRow>(this.prisma.gateway, query, gatewayPaginationConfig, {
      where,
      include: gatewayInclude,
    });
    return { ...page, data: await this.attachPrefixSummaries(page.data) };
  }

  async findById(id: string, organizationId: string | null) {
    const gateway = await this.prisma.gateway.findUnique({
      where: {
        id,
        ...(organizationId !== null ? { prefix: { organizationId } } : {}),
      },
      include: gatewayInclude,
    });
    if (!gateway) {
      throw new NotFoundException('Gateway not found');
    }
    return this.attachPrefixSummary(gateway);
  }

  async create(input: CreateGatewayInput, organizationId: string | null) {
    if (organizationId !== null) {
      await this.assertParentOwnership(
        { prefixId: input.prefixId, gatewayIpId: input.gatewayIpId, vrfId: input.vrfId ?? undefined },
        organizationId,
      );
    }

    const created = await conflictOnUniqueViolation(
      () =>
        this.prisma.gateway.create({
          data: {
            gatewayIpId: input.gatewayIpId,
            prefixId: input.prefixId,
            vrfId: input.vrfId ?? undefined,
            routingPriority: input.routingPriority ?? undefined,
          },
          include: gatewayInclude,
        }),
      gatewayConflictMessage({ prefixId: input.prefixId, gatewayIpId: input.gatewayIpId, vrfId: input.vrfId ?? null }),
    );
    return this.attachPrefixSummary(created);
  }

  async update(id: string, input: UpdateGatewayInput, organizationId: string | null) {
    const existing = await this.prisma.gateway.findUnique({
      where: {
        id,
        ...(organizationId !== null ? { prefix: { organizationId } } : {}),
      },
    });
    if (!existing) {
      throw new NotFoundException('Gateway not found');
    }

    // New parent FKs must be owned too — else a customer could re-point at another tenant's prefix.
    if (organizationId !== null) {
      const newParents = {
        prefixId: input.prefixId,
        gatewayIpId: input.gatewayIpId,
        vrfId: input.vrfId ?? undefined,
      };
      if (newParents.prefixId || newParents.gatewayIpId || newParents.vrfId) {
        await this.assertParentOwnership(newParents, organizationId);
      }
    }

    const updated = await conflictOnUniqueViolation(
      () => this.prisma.gateway.update({ where: { id }, data: input, include: gatewayInclude }),
      gatewayConflictMessage({
        prefixId: input.prefixId ?? existing.prefixId,
        gatewayIpId: input.gatewayIpId ?? existing.gatewayIpId,
        vrfId: input.vrfId !== undefined ? input.vrfId : existing.vrfId,
      }),
    );
    return this.attachPrefixSummary(updated);
  }

  async delete(id: string, organizationId: string | null) {
    const existing = await this.prisma.gateway.findUnique({
      where: {
        id,
        ...(organizationId !== null ? { prefix: { organizationId } } : {}),
      },
    });
    if (!existing) {
      throw new NotFoundException('Gateway not found');
    }
    await this.prisma.gateway.delete({ where: { id } });
  }

  // Set, clear and the reads (DHCP option 3, LATERAL joins) must agree on the "primary" row.
  // Prisma cannot order NULLS LAST, so the id is picked with the reads' raw-SQL order.
  private async findPrimaryIdForPrefix(prefixId: string, organizationId: string | null): Promise<string | null> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT g.id
      FROM "Gateway" g
      JOIN "IpAddress" ip ON ip.id = g."gatewayIpId" AND ip."deletedAt" IS NULL
      JOIN "Prefix" p ON p.id = g."prefixId"
      WHERE g."prefixId" = ${prefixId}
        ${organizationId !== null ? Prisma.sql`AND p."organizationId" = ${organizationId}` : Prisma.empty}
      ORDER BY g."routingPriority" ASC NULLS LAST, ip.address ASC, g."createdAt" ASC
      LIMIT 1
    `;
    return rows[0]?.id ?? null;
  }

  async upsertForPrefix(prefixId: string, gatewayIpId: string, organizationId: string | null) {
    const prefix = await this.prisma.prefix.findFirst({
      where: { id: prefixId, ...(organizationId !== null ? { organizationId } : {}) },
      select: { id: true, vrfId: true },
    });
    if (!prefix) {
      throw new NotFoundException('Prefix not found');
    }
    const existingId = await this.findPrimaryIdForPrefix(prefixId, organizationId);
    if (existingId) {
      return this.update(existingId, { gatewayIpId, vrfId: prefix.vrfId }, organizationId);
    }
    return this.create({ prefixId, gatewayIpId, vrfId: prefix.vrfId }, organizationId);
  }

  // Same primary selection as upsertForPrefix: a clear never sweeps away secondary rows.
  async deletePrimaryForPrefix(prefixId: string, organizationId: string | null): Promise<void> {
    const existingId = await this.findPrimaryIdForPrefix(prefixId, organizationId);
    if (existingId) {
      await this.delete(existingId, organizationId);
    }
  }

  // Prefix.prefix is Unsupported("cidr") — unreachable through a Prisma include, so the CIDR text is joined via raw SQL.
  private async attachPrefixSummaries(rows: GatewayRow[]) {
    if (rows.length === 0) {
      return [];
    }
    const prefixIds = [...new Set(rows.map((row) => row.prefixId))];
    const summaries = await this.prisma.$queryRaw<PrefixSummary[]>`
      SELECT id, prefix::text AS prefix
      FROM "Prefix"
      WHERE id IN (${Prisma.join(prefixIds)})
    `;
    const byId = new Map(summaries.map((summary) => [summary.id, summary]));
    return rows.map((row) => {
      const prefix = byId.get(row.prefixId);
      if (!prefix) {
        throw new NotFoundException('Gateway prefix not found');
      }
      return { ...row, prefix };
    });
  }

  private async attachPrefixSummary(row: GatewayRow) {
    const [withPrefix] = await this.attachPrefixSummaries([row]);
    if (!withPrefix) {
      throw new NotFoundException('Gateway prefix not found');
    }
    return withPrefix;
  }

  // 403 (not 404) on mismatch: the caller knowingly passed an ID they don't own.
  private async assertParentOwnership(
    parents: { prefixId?: string; gatewayIpId?: string; vrfId?: string },
    organizationId: string,
  ) {
    if (parents.prefixId) {
      const prefix = await this.prisma.prefix.findUnique({
        where: { id: parents.prefixId, organizationId },
        select: { id: true },
      });
      if (!prefix) {
        throw new ForbiddenException('Prefix does not belong to your organization');
      }
    }
    if (parents.gatewayIpId) {
      const ip = await this.prisma.ipAddress.findUnique({
        where: { id: parents.gatewayIpId, organizationId },
        select: { id: true },
      });
      if (!ip) {
        throw new ForbiddenException('Gateway IP does not belong to your organization');
      }
    }
    if (parents.vrfId) {
      const vrf = await this.prisma.vrf.findUnique({
        where: { id: parents.vrfId, organizationId },
        select: { id: true },
      });
      if (!vrf) {
        throw new ForbiddenException('VRF does not belong to your organization');
      }
    }
  }
}
