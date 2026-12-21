import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import {
  BondParametersSchema,
  IpAddress,
  IpamPrefix,
  ROUTE_DISTINGUISHER_MESSAGE,
  RouteDistinguisherSchema,
} from '@repo/api-client';
import { Prisma } from '@repo/database';
import { changelogCreateData, postgresError } from '@repo/device-domain';
import { type IpamScopeResource, ipamIpVipLockKey, ipamPrefixIdLockKey, ipamScopeLockKey } from '@repo/ipam';
import { changelogSnapshot, type IpamChangelogTable, isRecord } from '@repo/utils';
import { ContextService } from 'src/common/context/context.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { IpAddressRow, PrefixRow, VlanRow, VlanState, VrfState } from './ipam.types';
import { normalizeCidr } from './normalize-cidr';

const PREFIX_COLUMNS = Prisma.sql`
  p.id,
  p.prefix::text AS prefix,
  p.status,
  p.role,
  p."zoneId",
  p."organizationId",
  p."vrfId",
  p."parentId",
  p."vlanId",
  p."vrrpVipId",
  p."prefixRoleId",
  p."bondParameters",
  p."description",
  p."associatedPrefixId",
  p."createdAt",
  p."updatedAt",
  p."deletedAt"
`;

const IP_ADDRESS_COLUMNS = Prisma.sql`
  ip.id,
  ip.address::text AS address,
  ip.status,
  ip."dnsName",
  ip."organizationId",
  ip."vrfId",
  ip."interfaceId",
  ip."natInsideId",
  ip."createdAt",
  ip."updatedAt",
  ip."deletedAt"
`;

export const VLAN_COLUMNS = Prisma.sql`
  v.id,
  v.name,
  v.vid,
  v.description,
  v.status,
  v.role,
  v."tagServers",
  v."tagBridges",
  v."organizationId",
  v."vrfId",
  v."zoneId",
  v."vlanGroupId",
  v."createdAt",
  v."updatedAt",
  v."deletedAt"
`;

export interface IpamQueryExecutor {
  queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>;
  executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>;
  createChangelog(args: Prisma.ChangelogCreateArgs): Promise<unknown>;
}

@Injectable()
export class IpamTransactionRepository implements IpamQueryExecutor {
  public readonly queryRaw: <T = unknown>(query: TemplateStringsArray, ...values: unknown[]) => Promise<T>;
  public readonly executeRaw: (query: TemplateStringsArray, ...values: unknown[]) => Promise<number>;

  constructor(readonly client: Prisma.TransactionClient) {
    this.queryRaw = <T = unknown>(query: TemplateStringsArray, ...values: unknown[]) =>
      this.client.$queryRaw<T>(query, ...values);
    this.executeRaw = (query: TemplateStringsArray, ...values: unknown[]) => this.client.$executeRaw(query, ...values);
  }

  createChangelog(args: Prisma.ChangelogCreateArgs) {
    return this.client.changelog.create(args);
  }
}

@Injectable()
export abstract class BaseIpamRepository {
  constructor(
    protected readonly prisma: PrismaClient,
    protected readonly contextService: ContextService,
  ) {}

  queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]) {
    return this.prisma.$queryRaw<T>(query, ...values);
  }

  executeRaw(query: TemplateStringsArray, ...values: unknown[]) {
    return this.prisma.$executeRaw(query, ...values);
  }

  transaction<T>(handler: (tx: IpamTransactionRepository) => Promise<T>) {
    return this.prisma.$transaction((tx) => handler(new IpamTransactionRepository(tx)));
  }

  vrfCreate(args: Prisma.VrfCreateArgs) {
    return this.prisma.vrf.create(args);
  }

  vrfUpdate(args: Prisma.VrfUpdateArgs) {
    return this.prisma.vrf.update(args);
  }

  vrfFindFirst(args: Prisma.VrfFindFirstArgs) {
    return this.prisma.vrf.findFirst(args);
  }

  createChangelog(args: Prisma.ChangelogCreateArgs) {
    return this.prisma.changelog.create(args);
  }

  protected async lockIpamScope(
    executor: IpamQueryExecutor,
    resource: IpamScopeResource,
    organizationId: string,
    vrfId: string | null,
  ): Promise<void> {
    await executor.executeRaw`
      SELECT pg_advisory_xact_lock(hashtext(${ipamScopeLockKey(resource, organizationId, vrfId)}))
    `;
  }

  // Global advisory-lock order (deadlock-free iff every path respects it): lockIpamScope → lockIpamPrefix → lockIpamIp; subsets keep this relative order.

  // Serializes a VRF-changing updatePrefix against a VIP-assign on the same prefix — they lock DIFFERENT scope keys, so without this the assign could validate against a stale VRF and leave ip.vrfId !== prefix.vrfId.
  protected async lockIpamPrefix(executor: IpamQueryExecutor, organizationId: string, prefixId: string): Promise<void> {
    await executor.executeRaw`
      SELECT pg_advisory_xact_lock(hashtext(${ipamPrefixIdLockKey(organizationId, prefixId)}))
    `;
  }

  // Serializes VIP-assign vs IP-VRF-change on the same IpAddress (they lock DIFFERENT scope keys). Taken LAST in the global order; keyed on the IP id, not the VRF, so the lock holds across the very VRF change being guarded.
  protected async lockIpamIp(executor: IpamQueryExecutor, organizationId: string, ipId: string): Promise<void> {
    await executor.executeRaw`
      SELECT pg_advisory_xact_lock(hashtext(${ipamIpVipLockKey(organizationId, ipId)}))
    `;
  }

  protected throwConflictOnConstraintError(error: unknown, message: string): never {
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === 'P2002') {
        throw new ConflictException(message);
      }

      const postgresCode = error.code === 'P2010' ? (postgresError(error.meta)?.code ?? null) : null;
      if (postgresCode === '23505' || postgresCode === '23P01') {
        throw new ConflictException(message);
      }

      // CHECK violation (23514) is bad input, not a conflict — 400 with a neutral message,
      // not the caller's misleading overlap wording.
      if (postgresCode === '23514') {
        throw new BadRequestException(
          'This change violates a database constraint on the prefix (for example, a DHCP-enabled prefix requires a zone and a non-NAT role).',
        );
      }
    }

    throw error;
  }

  protected async requireVrf(id: string): Promise<VrfState> {
    const row = await this.vrfFindFirst({
      where: {
        id,
        organizationId: this.contextService.organizationId,
        deletedAt: null,
      },
    });
    if (!row) {
      throw new NotFoundException('VRF not found');
    }
    return row;
  }

  protected async requireVlan(id: string): Promise<VlanState> {
    const rows = await this.queryRaw<VlanRow[]>`
      SELECT ${VLAN_COLUMNS}
      FROM "Vlan" v
      WHERE v.id = ${id}
        AND v."organizationId" = ${this.contextService.organizationId}
        AND v."deletedAt" IS NULL
      LIMIT 1
    `;
    if (rows.length === 0) {
      throw new NotFoundException('VLAN not found');
    }
    return this.toVlan(rows[0]);
  }

  protected async requireZone(id: string): Promise<void> {
    const rows = await this.queryRaw<Array<{ id: string }>>`
      SELECT z.id
      FROM "Zone" z
      WHERE z.id = ${id}
        AND z."organizationId" = ${this.contextService.organizationId}
        AND z."deletedAt" IS NULL
      LIMIT 1
    `;
    if (rows.length === 0) {
      throw new NotFoundException('Zone not found');
    }
  }

  // Prefix/VLAN roles are a global catalog (no org/soft-delete scoping), unlike zones/VRFs.
  protected async requirePrefixRole(id: string): Promise<void> {
    const rows = await this.queryRaw<Array<{ id: string }>>`
      SELECT r.id
      FROM "IpamPrefixVlanRole" r
      WHERE r.id = ${id}
      LIMIT 1
    `;
    if (rows.length === 0) {
      throw new NotFoundException('Prefix role not found');
    }
  }

  protected async requirePrefix(id: string): Promise<IpamPrefix> {
    const rows = await this.queryRaw<PrefixRow[]>`
      SELECT ${PREFIX_COLUMNS}
      FROM "Prefix" p
      WHERE p.id = ${id}
        AND p."organizationId" = ${this.contextService.organizationId}
        AND p."deletedAt" IS NULL
      LIMIT 1
    `;
    if (rows.length === 0) {
      throw new NotFoundException('Prefix not found');
    }
    return this.toPrefix(rows[0]);
  }

  protected async requireIpAddress(id: string): Promise<IpAddress> {
    const rows = await this.queryRaw<IpAddressRow[]>`
      SELECT ${IP_ADDRESS_COLUMNS}
      FROM "IpAddress" ip
      WHERE ip.id = ${id}
        AND ip."organizationId" = ${this.contextService.organizationId}
        AND ip."deletedAt" IS NULL
      LIMIT 1
    `;
    if (rows.length === 0) {
      throw new NotFoundException('IP address not found');
    }
    return this.toIpAddress(rows[0]);
  }

  /** Live rows a VRF holds, read through `executor` so a cascade sees them under its own locks. */
  protected async prefixesInVrf(vrfId: string, executor: IpamQueryExecutor): Promise<IpamPrefix[]> {
    const rows = await executor.queryRaw<PrefixRow[]>`
      SELECT ${PREFIX_COLUMNS}
      FROM "Prefix" p
      WHERE p."vrfId" = ${vrfId}
        AND p."organizationId" = ${this.contextService.organizationId}
        AND p."deletedAt" IS NULL
    `;
    return rows.map((row) => this.toPrefix(row));
  }

  protected async ipAddressesInVrf(vrfId: string, executor: IpamQueryExecutor): Promise<IpAddress[]> {
    const rows = await executor.queryRaw<IpAddressRow[]>`
      SELECT ${IP_ADDRESS_COLUMNS}
      FROM "IpAddress" ip
      WHERE ip."vrfId" = ${vrfId}
        AND ip."organizationId" = ${this.contextService.organizationId}
        AND ip."deletedAt" IS NULL
    `;
    return rows.map((row) => this.toIpAddress(row));
  }

  protected async vlansInVrf(vrfId: string, executor: IpamQueryExecutor): Promise<VlanState[]> {
    const rows = await executor.queryRaw<VlanRow[]>`
      SELECT ${VLAN_COLUMNS}
      FROM "Vlan" v
      WHERE v."vrfId" = ${vrfId}
        AND v."organizationId" = ${this.contextService.organizationId}
        AND v."deletedAt" IS NULL
    `;
    return rows.map((row) => this.toVlan(row));
  }

  protected async validatePrefixParent(
    parentId: string | null,
    childPrefix: string,
    vrfId: string | null,
    organizationId: string,
    excludePrefixId?: string,
    executor: IpamQueryExecutor = this,
  ): Promise<void> {
    if (!parentId) {
      return;
    }

    const parentRows = await executor.queryRaw<Array<{ id: string; prefix: string; vrfId: string | null }>>`
      SELECT p.id, p.prefix::text AS prefix, p."vrfId"
      FROM "Prefix" p
      WHERE p.id = ${parentId}
        AND p."organizationId" = ${organizationId}
        AND p."deletedAt" IS NULL
      LIMIT 1
    `;
    if (parentRows.length === 0) {
      throw new NotFoundException('Parent prefix not found');
    }

    if (excludePrefixId && parentId === excludePrefixId) {
      throw new BadRequestException('Prefix cannot be its own parent');
    }

    const parent = parentRows[0];
    if ((parent.vrfId ?? null) !== (vrfId ?? null)) {
      throw new BadRequestException('Parent prefix must be in the same VRF as the child prefix');
    }

    const containmentRows = await executor.queryRaw<Array<{ contained: boolean }>>`
      SELECT (${childPrefix}::cidr << ${parent.prefix}::cidr) AS contained
    `;
    if (containmentRows.length === 0 || !containmentRows[0].contained) {
      throw new BadRequestException('Parent prefix must strictly contain child prefix');
    }
  }

  protected async validatePrefixVlanCompatibility(
    prefixVrfId: string | null,
    vlanId: string | null,
    organizationId: string,
    executor: IpamQueryExecutor = this,
  ): Promise<void> {
    if (!vlanId) {
      return;
    }
    const rows = await executor.queryRaw<Array<{ id: string; vrfId: string | null }>>`
      SELECT v.id, v."vrfId"
      FROM "Vlan" v
      WHERE v.id = ${vlanId}
        AND v."organizationId" = ${organizationId}
        AND v."deletedAt" IS NULL
      LIMIT 1
    `;
    if (rows.length === 0) {
      throw new NotFoundException('VLAN not found');
    }
    const vlan = rows[0];
    if ((vlan.vrfId ?? null) !== (prefixVrfId ?? null)) {
      throw new BadRequestException('VLAN VRF scope must match prefix VRF scope');
    }
  }

  private async assertIpEligibleForPrefix({
    ipId,
    candidatePrefix,
    candidateVrfId,
    label,
    executor,
  }: {
    ipId: string;
    candidatePrefix: string;
    candidateVrfId: string | null;
    label: string;
    executor: IpamQueryExecutor;
  }): Promise<void> {
    const rows = await executor.queryRaw<Array<{ id: string; vrfId: string | null; address: string }>>`
      SELECT ip.id, ip."vrfId", ip.address::text AS address
      FROM "IpAddress" ip
      WHERE ip.id = ${ipId}
        AND ip."organizationId" = ${this.contextService.organizationId}
        AND ip."deletedAt" IS NULL
      LIMIT 1
    `;
    if (rows.length === 0) {
      throw new NotFoundException(`${label} address not found`);
    }
    const ip = rows[0];
    if ((ip.vrfId ?? null) !== (candidateVrfId ?? null)) {
      throw new BadRequestException(`${label} VRF scope must match prefix VRF scope`);
    }
    const containment = await executor.queryRaw<Array<{ contained: boolean }>>`
      SELECT (${ip.address}::inet <<= ${candidatePrefix}::cidr) AS contained
    `;
    if (containment.length === 0 || !containment[0].contained) {
      throw new BadRequestException(`${label} must be within the target prefix`);
    }
  }

  protected async validatePrefixGateway({
    prefixId,
    gatewayIpId,
    candidatePrefix,
    candidateVrfId,
    executor = this,
  }: {
    prefixId: string;
    gatewayIpId: string | null;
    candidatePrefix: string;
    candidateVrfId: string | null;
    executor?: IpamQueryExecutor;
  }): Promise<void> {
    if (!gatewayIpId) {
      return;
    }
    await this.assertIpEligibleForPrefix({
      ipId: gatewayIpId,
      candidatePrefix,
      candidateVrfId,
      label: 'Gateway IP',
      executor,
    });

    const duplicateGateway = await executor.queryRaw<Array<{ id: string }>>`
      SELECT g.id
      FROM "Gateway" g
      JOIN "Prefix" p ON p.id = g."prefixId"
      WHERE g."prefixId" <> ${prefixId}
        AND p."organizationId" = ${this.contextService.organizationId}
        AND p."deletedAt" IS NULL
        AND g."gatewayIpId" = ${gatewayIpId}
      LIMIT 1
    `;
    if (duplicateGateway.length > 0) {
      throw new ConflictException('Gateway IP is already assigned to another prefix');
    }
  }

  // Re-read inside the locked tx — the pre-lock snapshot VRF can be stale after a concurrent VRF-changing update.
  protected async readPrefixVrfAndRole(
    prefixId: string,
    executor: IpamQueryExecutor,
  ): Promise<{ vrfId: string | null; role: string | null }> {
    const rows = await executor.queryRaw<Array<{ vrfId: string | null; role: string | null }>>`
      SELECT p."vrfId", p.role
      FROM "Prefix" p
      WHERE p.id = ${prefixId}
        AND p."organizationId" = ${this.contextService.organizationId}
        AND p."deletedAt" IS NULL
      LIMIT 1
    `;
    if (rows.length === 0) {
      throw new NotFoundException('Prefix not found');
    }
    return { vrfId: rows[0].vrfId ?? null, role: rows[0].role ?? null };
  }

  protected async readPrefixVrrpVipId(prefixId: string, executor: IpamQueryExecutor): Promise<string | null> {
    const rows = await executor.queryRaw<Array<{ vrrpVipId: string | null }>>`
      SELECT p."vrrpVipId"
      FROM "Prefix" p
      WHERE p.id = ${prefixId}
        AND p."organizationId" = ${this.contextService.organizationId}
        AND p."deletedAt" IS NULL
      LIMIT 1
    `;
    return rows[0]?.vrrpVipId ?? null;
  }

  protected async validatePrefixVrrpVip({
    prefixId,
    vrrpVipId,
    candidatePrefix,
    candidateVrfId,
    executor = this,
  }: {
    prefixId: string;
    vrrpVipId: string | null;
    candidatePrefix: string;
    candidateVrfId: string | null;
    executor?: IpamQueryExecutor;
  }): Promise<void> {
    if (!vrrpVipId) {
      return;
    }
    await this.assertIpEligibleForPrefix({
      ipId: vrrpVipId,
      candidatePrefix,
      candidateVrfId,
      label: 'VRRP VIP',
      executor,
    });

    const ipState = await executor.queryRaw<Array<{ family: number; interfaceId: string | null }>>`
      SELECT family(ip.address) AS family, ip."interfaceId"
      FROM "IpAddress" ip
      WHERE ip.id = ${vrrpVipId}
        AND ip."organizationId" = ${this.contextService.organizationId}
        AND ip."deletedAt" IS NULL
      LIMIT 1
    `;
    const state = ipState[0];
    if (state && Number(state.family) !== 4) {
      throw new BadRequestException('VRRP VIP must be an IPv4 address');
    }
    if (state && state.interfaceId !== null) {
      throw new ConflictException('VRRP VIP address is assigned to a device interface; choose an unassigned address');
    }

    const duplicateVip = await executor.queryRaw<Array<{ id: string }>>`
      SELECT p.id
      FROM "Prefix" p
      WHERE p.id <> ${prefixId}
        AND p."organizationId" = ${this.contextService.organizationId}
        AND p."deletedAt" IS NULL
        AND p."vrrpVipId" = ${vrrpVipId}
      LIMIT 1
    `;
    if (duplicateVip.length > 0) {
      throw new ConflictException('VRRP VIP is already assigned to another prefix');
    }
  }

  protected async validateIpRangeScope(prefix: IpamPrefix, vrfId: string | null): Promise<void> {
    if ((prefix.vrfId ?? null) !== (vrfId ?? null)) {
      throw new BadRequestException('IP range VRF scope must match parent prefix VRF scope');
    }
  }

  protected async validateIpRangeBounds(prefix: IpamPrefix, start: string, end: string): Promise<void> {
    const orderRows = await this.queryRaw<Array<{ valid: boolean }>>`
      SELECT (${start}::inet <= ${end}::inet) AS valid
    `;
    if (orderRows.length === 0 || !orderRows[0].valid) {
      throw new BadRequestException('IP range start must be less than or equal to end');
    }

    const containmentRows = await this.queryRaw<Array<{ startContained: boolean; endContained: boolean }>>`
      SELECT
        (${start}::inet <<= ${prefix.prefix}::cidr) AS "startContained",
        (${end}::inet <<= ${prefix.prefix}::cidr) AS "endContained"
    `;
    if (containmentRows.length === 0) {
      throw new BadRequestException('Unable to validate IP range containment');
    }
    if (!containmentRows[0].startContained || !containmentRows[0].endContained) {
      throw new BadRequestException('IP range bounds must both be within the parent prefix');
    }
  }

  protected async normalizeCidr(input: string): Promise<string> {
    return normalizeCidr(this.prisma, input);
  }

  protected async normalizeInet(input: string): Promise<string> {
    try {
      const rows = await this.queryRaw<Array<{ normalized: string }>>`
        SELECT ${input}::inet::text AS normalized
      `;
      if (rows.length === 0 || !rows[0].normalized) {
        throw new BadRequestException('Invalid IP address');
      }
      return rows[0].normalized;
    } catch {
      throw new BadRequestException('Invalid IP address');
    }
  }

  protected validateRd(rd: string | null | undefined): void {
    if (!rd) {
      return;
    }
    if (!RouteDistinguisherSchema.safeParse(rd).success) {
      throw new BadRequestException(ROUTE_DISTINGUISHER_MESSAGE);
    }
  }

  protected toPrefix(row: PrefixRow): IpamPrefix {
    return {
      id: row.id,
      prefix: row.prefix,
      status: row.status,
      role: row.role,
      zoneId: row.zoneId,
      organizationId: row.organizationId,
      vrfId: row.vrfId,
      parentId: row.parentId,
      vlanId: row.vlanId,
      vrrpVipId: row.vrrpVipId,
      prefixRoleId: row.prefixRoleId,
      description: row.description,
      associatedPrefixId: row.associatedPrefixId,
      // bondParameters is JSONB (external data): validate on read and degrade malformed legacy values
      // to null rather than 500-ing the whole prefix; the write path enforces the shape.
      bondParameters: BondParametersSchema.safeParse(row.bondParameters).data ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      deletedAt: row.deletedAt,
    };
  }

  protected toIpAddress(row: IpAddressRow): IpAddress {
    return {
      id: row.id,
      address: row.address,
      status: row.status,
      dnsName: row.dnsName,
      organizationId: row.organizationId,
      vrfId: row.vrfId,
      interfaceId: row.interfaceId,
      natInsideId: row.natInsideId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      deletedAt: row.deletedAt,
    };
  }

  protected toVlan(row: VlanRow): VlanState {
    return {
      id: row.id,
      name: row.name,
      vid: row.vid,
      description: row.description,
      status: row.status,
      role: row.role,
      tagServers: row.tagServers,
      tagBridges: row.tagBridges,
      organizationId: row.organizationId,
      vrfId: row.vrfId,
      zoneId: row.zoneId,
      vlanGroupId: row.vlanGroupId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      deletedAt: row.deletedAt,
    };
  }

  protected toInt(value: bigint | number): number {
    if (typeof value === 'bigint') {
      if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new InternalServerErrorException('Numeric value exceeds JavaScript safe integer range');
      }
      return Number(value);
    }
    return value;
  }

  protected async writeAudit(
    tableName: IpamChangelogTable,
    pk: string,
    before: Prisma.InputJsonObject | null,
    after: Prisma.InputJsonObject | null,
    executor: IpamQueryExecutor = this,
  ): Promise<void> {
    const { actorId, actorType } = this.contextService.resolveActor();
    await executor.createChangelog({
      data: changelogCreateData(tableName, pk, before && changelogSnapshot(before), after && changelogSnapshot(after), {
        organizationId: this.contextService.identity?.organizationId ?? null,
        actorId,
        actorType,
      }),
    });
  }

  protected toJsonObject(input: object): Prisma.InputJsonObject {
    const jsonValue = this.toJsonValue(input);
    if (this.isJsonObject(jsonValue)) {
      return jsonValue;
    }
    return {};
  }

  protected toJsonValue(value: unknown): Prisma.InputJsonValue {
    if (value === null) {
      return null;
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      return value;
    }
    if (value instanceof Date) {
      return value.toISOString();
    }
    if (Array.isArray(value)) {
      const items: Prisma.InputJsonValue[] = [];
      for (const item of value) {
        items.push(this.toJsonValue(item));
      }
      return items;
    }
    if (typeof value === 'object') {
      const result: Record<string, Prisma.InputJsonValue> = {};
      for (const [key, entry] of Object.entries(value)) {
        result[key] = this.toJsonValue(entry);
      }
      return result;
    }
    return String(value);
  }

  protected isJsonObject(value: Prisma.InputJsonValue): value is Prisma.InputJsonObject {
    return isRecord(value);
  }
}
