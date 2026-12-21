import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { CreateVlanGroupRequest, VLAN_VID_MAX, VLAN_VID_MIN, VlanGroupListQuery } from '@repo/api-client';
import type { Prisma } from '@repo/database';
import { paginateQuery } from '@repo/database/pagination';
import { PrismaClient } from 'src/prisma/prisma.client';
import { vlanGroupPaginationConfig } from './vlan-group.pagination';

export interface UpdateVlanGroupInput {
  name?: string;
  description?: string | null;
  minVid?: number;
  maxVid?: number;
  zoneId?: string | null;
}

export function customerReadWhere(organizationId: string) {
  return {
    OR: [{ zone: { organizationId } }, { zoneId: null }],
  };
}

/** Zone summary and the caller's active VLAN count; a null organization counts every tenant's VLANs. */
function relations(organizationId: string | null) {
  return {
    zone: { select: { id: true, name: true } },
    _count: { select: { vlans: { where: { deletedAt: null, ...(organizationId ? { organizationId } : {}) } } } },
  } satisfies Prisma.VlanGroupInclude;
}

export type VlanGroupWithRelations = Prisma.VlanGroupGetPayload<{ include: ReturnType<typeof relations> }>;

@Injectable()
export class VlanGroupRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async list(query: VlanGroupListQuery, organizationId: string | null) {
    return paginateQuery<VlanGroupWithRelations>(this.prisma.vlanGroup, query, vlanGroupPaginationConfig, {
      where: { deletedAt: null, ...(organizationId === null ? {} : customerReadWhere(organizationId)) },
      include: relations(organizationId),
    });
  }

  async findById(id: string, organizationId: string | null) {
    if (organizationId === null) {
      const group = await this.prisma.vlanGroup.findUnique({
        where: { id, deletedAt: null },
        include: relations(null),
      });
      if (!group) {
        throw new NotFoundException('VLAN group not found');
      }
      return group;
    }

    const group = await this.prisma.vlanGroup.findUnique({
      where: { id, deletedAt: null, ...customerReadWhere(organizationId) },
      include: relations(organizationId),
    });
    if (!group) {
      throw new NotFoundException('VLAN group not found');
    }
    return group;
  }

  async create(input: CreateVlanGroupRequest, organizationId: string | null) {
    if (organizationId !== null) {
      // Zoneless creates deliberately rejected: customers must not manufacture global VlanGroups.
      if (!input.zoneId) {
        throw new BadRequestException('zoneId is required');
      }
      await this.assertZoneOwnership(input.zoneId, organizationId);
    }

    this.validateVidRange(input.minVid ?? VLAN_VID_MIN, input.maxVid ?? VLAN_VID_MAX);

    const created = await this.prisma.vlanGroup.create({
      data: {
        name: input.name,
        description: input.description ?? undefined,
        minVid: input.minVid,
        maxVid: input.maxVid,
        zoneId: input.zoneId ?? undefined,
      },
      include: relations(organizationId),
    });
    return created;
  }

  async update(id: string, input: UpdateVlanGroupInput, organizationId: string | null) {
    const existing = await this.prisma.vlanGroup.findUnique({ where: { id, deletedAt: null } });
    if (!existing) {
      throw new NotFoundException('VLAN group not found');
    }

    if (organizationId !== null) {
      if (existing.zoneId === null) {
        throw new NotFoundException('VLAN group not found');
      }
      await this.assertZoneOwnership(existing.zoneId, organizationId);
      if (input.zoneId === null) {
        throw new BadRequestException('zoneId is required');
      }
      if (input.zoneId !== undefined) await this.assertZoneOwnership(input.zoneId, organizationId);
    }

    // After tenancy checks (denied write stays 404/403, not 400); validate the merged pair — a one-sided update must still satisfy the DB range check against the unchanged bound.
    if (input.minVid !== undefined || input.maxVid !== undefined) {
      const minVid = input.minVid ?? existing.minVid;
      const maxVid = input.maxVid ?? existing.maxVid;
      this.validateVidRange(minVid, maxVid);
      const outside = await this.prisma.vlan.count({
        where: { vlanGroupId: id, deletedAt: null, OR: [{ vid: { lt: minVid } }, { vid: { gt: maxVid } }] },
      });
      if (outside > 0) {
        throw new BadRequestException(
          `${outside} VLAN${outside === 1 ? '' : 's'} in this group fall${outside === 1 ? 's' : ''} outside ${minVid}-${maxVid}`,
        );
      }
    }

    const updated = await this.prisma.vlanGroup.update({
      where: { id },
      data: input,
      include: relations(organizationId),
    });
    return updated;
  }

  async delete(id: string, organizationId: string | null) {
    const existing = await this.prisma.vlanGroup.findUnique({ where: { id, deletedAt: null } });
    if (!existing) {
      throw new NotFoundException('VLAN group not found');
    }

    if (organizationId !== null) {
      if (existing.zoneId === null) {
        throw new NotFoundException('VLAN group not found');
      }
      await this.assertZoneOwnership(existing.zoneId, organizationId);
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.vlan.updateMany({ where: { vlanGroupId: id, deletedAt: null }, data: { vlanGroupId: null } });
      // Stamped only while live: a rival delete that committed first leaves this one a 404, not a second stamp.
      const [stamped] = await tx.vlanGroup.updateManyAndReturn({
        where: { id, deletedAt: null },
        data: { deletedAt: new Date() },
      });
      if (!stamped) {
        throw new NotFoundException('VLAN group not found');
      }
      return stamped;
    });
  }

  private validateVidRange(minVid: number, maxVid: number): void {
    if (minVid < VLAN_VID_MIN || minVid > VLAN_VID_MAX) {
      throw new BadRequestException(`minVid must be between ${VLAN_VID_MIN} and ${VLAN_VID_MAX} (got ${minVid})`);
    }
    if (maxVid < VLAN_VID_MIN || maxVid > VLAN_VID_MAX) {
      throw new BadRequestException(`maxVid must be between ${VLAN_VID_MIN} and ${VLAN_VID_MAX} (got ${maxVid})`);
    }
    if (maxVid < minVid) {
      throw new BadRequestException('maxVid must be greater than or equal to minVid');
    }
  }

  private async assertZoneOwnership(zoneId: string, organizationId: string) {
    const zone = await this.prisma.zone.findUnique({
      where: { id: zoneId, organizationId },
      select: { id: true },
    });
    if (!zone) {
      throw new ForbiddenException('Zone does not belong to your organization');
    }
  }
}
