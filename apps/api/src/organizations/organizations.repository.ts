import { ConflictException, ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { Prisma, TenantType } from '@repo/database';
import { SUPPLY_TENANCY_POLICY, type SupplyTenancyPolicy } from 'src/common/authz/supply-tenancy-policy';
import { PrismaClient } from 'src/prisma/prisma.client';

export type OrganizationSummary = { id: string; name: string };

export type OrganizationFilters = Prisma.OrganizationWhereInput;

@Injectable()
export class OrganizationsRepository {
  constructor(
    private readonly prisma: PrismaClient,
    @Inject(SUPPLY_TENANCY_POLICY) private readonly supplyTenancy: SupplyTenancyPolicy,
  ) {}

  /** Creates an organization; rejects with a ConflictException if a live organization already has this name, ignoring case. */
  createOrganization(data: { name: string; tenantType: TenantType }, tx?: Prisma.TransactionClient) {
    const run = async (tx: Prisma.TransactionClient) => {
      // No unique index backs Organization.name, so creates are serialised here to keep two
      // same-name requests from both passing the check.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('organization_create'))`;
      // Raw because Prisma renders mode: 'insensitive' equality as ILIKE, which reads % and _ as wildcards.
      const clashes = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "Organization" WHERE lower(name) = lower(${data.name}) AND "deletedAt" IS NULL LIMIT 1
      `;
      if (clashes.length > 0) {
        throw new ConflictException('An organization with this name already exists');
      }
      if (data.tenantType === TenantType.SupplyCustomer) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('supply_tenant_create'))`;
        const existing = await tx.organization.count({
          where: { deletedAt: null, tenantType: TenantType.SupplyCustomer },
        });
        if (existing >= this.supplyTenancy.maxSupplyTenants()) {
          throw new ForbiddenException('This instance has reached its supply-organization limit.');
        }
      }
      return tx.organization.create({ data });
    };
    return tx ? run(tx) : this.prisma.$transaction(run);
  }

  updateOrganization(id: string, data: Prisma.OrganizationUpdateInput, tx?: Prisma.TransactionClient) {
    return (tx ?? this.prisma).organization.update({
      where: { id },
      data,
    });
  }

  findUserById(userId: string) {
    return this.prisma.user.findUnique({
      where: { id: userId },
    });
  }

  listMembershipsForUser(userId: string) {
    return this.prisma.member.findMany({
      where: {
        userId,
        deletedAt: null,
        organization: { deletedAt: null },
      },
      include: {
        organization: true,
        assignedRole: {
          select: {
            id: true,
            name: true,
            slug: true,
            rolePermissions: {
              select: { permission: { select: { resource: true, action: true } } },
            },
          },
        },
      },
    });
  }

  findOrganizationById(organizationId: string, tx?: Prisma.TransactionClient) {
    return (tx ?? this.prisma).organization.findUnique({
      where: { id: organizationId },
    });
  }

  findMembership(userId: string, organizationId: string) {
    return this.prisma.member.findFirst({
      where: {
        userId,
        organizationId,
        deletedAt: null,
      },
    });
  }

  setActiveOrganizationForSession(sessionId: string, userId: string, organizationId: string) {
    return this.prisma.session.updateMany({
      where: {
        id: sessionId,
        userId,
        expiresAt: {
          gt: new Date(),
        },
      },
      data: { activeOrganizationId: organizationId },
    });
  }

  findOrganization(filters: Prisma.OrganizationWhereInput) {
    return this.prisma.organization.findFirst({ where: filters });
  }

  findAllActiveOrganizations(): Promise<OrganizationSummary[]> {
    return this.prisma.organization.findMany({
      where: { deletedAt: null },
      orderBy: { name: 'asc' },
      select: { id: true, name: true },
    });
  }

  findSupplyOrganizationsWithDeviceCount() {
    return this.prisma.organization.findMany({
      where: { deletedAt: null, tenantType: TenantType.SupplyCustomer },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, devicesAsSupplier: { select: { id: true }, take: 1 } },
    });
  }
}
