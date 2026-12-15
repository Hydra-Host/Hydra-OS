import type {
  CreateDnsDomain,
  CreateDnsRecord,
  DnsRecordListQuery,
  UpdateDnsDomain,
  UpdateDnsRecord,
  ZoneDnsConfig,
} from '@repo/api-client';
import { validateDnsRecordName, validateDnsRecordValue } from '@repo/api-client';
import { isUniqueViolation, Prisma, type PrismaClient } from '@repo/database';
import type { z } from 'zod';

/** Each caller maps these to its own HTTP errors. */
export interface DnsWriteErrors {
  notFound(message: string): Error;
  conflict(message: string): Error;
  badRequest(message: string): Error;
}

type DnsClient = Pick<PrismaClient, 'zone' | 'dnsDomain' | 'dnsRecord' | '$transaction'>;

const DOMAIN_TAKEN = 'A domain with this name already exists in this zone';
const RECORD_TAKEN = 'A record with this name, type, and value already exists';

const DNS_DOMAIN_SELECT = {
  id: true,
  name: true,
  type: true,
  zoneId: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.DnsDomainSelect;

const DNS_RECORD_SELECT = {
  id: true,
  name: true,
  type: true,
  value: true,
  source: true,
  ttlOverride: true,
  domainId: true,
  deviceId: true,
  ipAddressId: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.DnsRecordSelect;

export const DNS_ZONE_CONFIG_SELECT = {
  dnsEnabled: true,
  dnsUpstreamResolvers: true,
  dnsTtlSeconds: true,
  dnsCacheSize: true,
  dnsOwnedDomain: true,
  dnsUpstreamTimeoutMs: true,
  dnsPollMs: true,
  dnsTcpMaxConnections: true,
  dnsTcpMaxQueriesPerConn: true,
  dnsTcpIdleTimeoutMs: true,
  dnsTcpMaxMessageBytes: true,
  dnsMaxTtlSeconds: true,
  dnsMaxCacheTtlSeconds: true,
  dnsMinCacheTtlSeconds: true,
  dnsNegTtlSeconds: true,
} satisfies Prisma.ZoneSelect;

export type DnsZoneConfigRow = Prisma.ZoneGetPayload<{ select: typeof DNS_ZONE_CONFIG_SELECT }>;

function zoneDnsConfigData(body: ZoneDnsConfig) {
  return {
    dnsEnabled: body.enabled,
    dnsUpstreamResolvers: body.upstreamResolvers,
    dnsTtlSeconds: body.ttlSeconds,
    dnsCacheSize: body.cacheSize,
    dnsOwnedDomain: body.ownedDomain,
    dnsUpstreamTimeoutMs: body.upstreamTimeoutMs,
    dnsPollMs: body.pollMs,
    dnsTcpMaxConnections: body.tcpMaxConnections,
    dnsTcpMaxQueriesPerConn: body.tcpMaxQueriesPerConn,
    dnsTcpIdleTimeoutMs: body.tcpIdleTimeoutMs,
    dnsTcpMaxMessageBytes: body.tcpMaxMessageBytes,
    dnsMaxTtlSeconds: body.maxTtlSeconds,
    dnsMaxCacheTtlSeconds: body.maxCacheTtlSeconds,
    dnsMinCacheTtlSeconds: body.minCacheTtlSeconds,
    dnsNegTtlSeconds: body.negTtlSeconds,
  } satisfies Prisma.ZoneUpdateInput;
}

function mapZoneDnsConfig(row: DnsZoneConfigRow): ZoneDnsConfig {
  return {
    enabled: row.dnsEnabled,
    upstreamResolvers: row.dnsUpstreamResolvers,
    ttlSeconds: row.dnsTtlSeconds,
    cacheSize: row.dnsCacheSize,
    ownedDomain: row.dnsOwnedDomain,
    upstreamTimeoutMs: row.dnsUpstreamTimeoutMs,
    pollMs: row.dnsPollMs,
    tcpMaxConnections: row.dnsTcpMaxConnections,
    tcpMaxQueriesPerConn: row.dnsTcpMaxQueriesPerConn,
    tcpIdleTimeoutMs: row.dnsTcpIdleTimeoutMs,
    tcpMaxMessageBytes: row.dnsTcpMaxMessageBytes,
    maxTtlSeconds: row.dnsMaxTtlSeconds,
    maxCacheTtlSeconds: row.dnsMaxCacheTtlSeconds,
    minCacheTtlSeconds: row.dnsMinCacheTtlSeconds,
    negTtlSeconds: row.dnsNegTtlSeconds,
  };
}

async function conflictOnUniqueViolation<T>(write: () => Promise<T>, conflict: () => Error): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (isUniqueViolation(error)) throw conflict();
    throw error;
  }
}

// FQDN trailing dots are valid input but never appear in parsed queries — store the canonical dot-less form or
// authoritative lookups on the zone controller can never match.
const canonicalDomainName = (name: string) => name.replace(/\.$/, '');

/** A zone's DNS config, domains and manual records; callers check permissions and the zone first, then republish. */
export class DnsZoneWrites {
  constructor(
    private readonly prisma: DnsClient,
    private readonly errors: DnsWriteErrors,
  ) {}

  /** Pass the organization to scope the zone to it; omit it for a cross-tenant caller. */
  async getConfig(zoneId: string, organizationId?: string): Promise<ZoneDnsConfig> {
    const row = await this.prisma.zone.findUnique({
      where: { id: zoneId, deletedAt: null, ...(organizationId ? { organizationId } : {}) },
      select: DNS_ZONE_CONFIG_SELECT,
    });
    if (!row) throw this.errors.notFound('Zone not found');
    return mapZoneDnsConfig(row);
  }

  async updateConfig(zoneId: string, body: ZoneDnsConfig, organizationId?: string): Promise<ZoneDnsConfig> {
    try {
      const row = await this.prisma.zone.update({
        where: { id: zoneId, deletedAt: null, ...(organizationId ? { organizationId } : {}) },
        data: zoneDnsConfigData(body),
        select: DNS_ZONE_CONFIG_SELECT,
      });
      return mapZoneDnsConfig(row);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        throw this.errors.notFound('Zone not found');
      }
      throw error;
    }
  }

  listDomains(zoneId: string) {
    return this.prisma.dnsDomain.findMany({
      where: { zoneId, deletedAt: null },
      orderBy: { name: 'asc' },
      select: DNS_DOMAIN_SELECT,
    });
  }

  async getDomain(zoneId: string, domainId: string) {
    const domain = await this.prisma.dnsDomain.findUnique({
      where: { id: domainId },
      select: { ...DNS_DOMAIN_SELECT, deletedAt: true },
    });
    if (!domain || domain.deletedAt || domain.zoneId !== zoneId) {
      throw this.errors.notFound('DNS domain not found');
    }
    const { deletedAt: _deletedAt, ...response } = domain;
    return response;
  }

  createDomain(zoneId: string, dto: CreateDnsDomain) {
    return conflictOnUniqueViolation(
      () =>
        this.prisma.dnsDomain.create({
          data: { name: canonicalDomainName(dto.name), type: dto.type, zoneId },
          select: DNS_DOMAIN_SELECT,
        }),
      () => this.errors.conflict(DOMAIN_TAKEN),
    );
  }

  async updateDomain(zoneId: string, domainId: string, dto: UpdateDnsDomain) {
    const domain = await this.getDomain(zoneId, domainId);
    return conflictOnUniqueViolation(
      () =>
        this.prisma.dnsDomain.update({
          where: { id: domain.id },
          data: { name: canonicalDomainName(dto.name) },
          select: DNS_DOMAIN_SELECT,
        }),
      () => this.errors.conflict(DOMAIN_TAKEN),
    );
  }

  /** Soft-deletes the domain and its records; resolves to the deleted domain for the caller's audit line. */
  async deleteDomain(zoneId: string, domainId: string) {
    const domain = await this.getDomain(zoneId, domainId);
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.dnsDomain.update({ where: { id: domain.id }, data: { deletedAt: now } }),
      this.prisma.dnsRecord.updateMany({ where: { domainId: domain.id, deletedAt: null }, data: { deletedAt: now } }),
    ]);
    return domain;
  }

  async listRecords(zoneId: string, domainId: string, query: DnsRecordListQuery) {
    await this.getDomain(zoneId, domainId);
    const records = await this.prisma.dnsRecord.findMany({
      where: { domainId, deletedAt: null, ...(query.source ? { source: query.source } : {}) },
      select: { ...DNS_RECORD_SELECT, device: { select: { role: true } } },
      orderBy: [{ name: 'asc' }, { type: 'asc' }],
    });
    return records.map(({ device, ...record }) => ({ ...record, deviceRole: device?.role ?? null }));
  }

  async createRecord(zoneId: string, domainId: string, dto: CreateDnsRecord) {
    await this.getDomain(zoneId, domainId);

    // Live row first: after a manual soft-delete, derivation can add a live AUTO twin beside the tombstone
    // (partial unique index) — reviving the tombstone would collide, so pin the live row instead.
    const existing = await this.prisma.dnsRecord.findFirst({
      where: { domainId, name: dto.name, type: dto.type, value: dto.value },
      orderBy: { deletedAt: { sort: 'asc', nulls: 'first' } },
    });

    // A live AUTO twin is not a conflict: creating the same record manually pins it MANUAL
    // (derivation yields to MANUAL on name+type). Only a live MANUAL duplicate rejects.
    if (existing && !existing.deletedAt && existing.source === 'MANUAL') {
      throw this.errors.conflict(RECORD_TAKEN);
    }

    const record = await conflictOnUniqueViolation(
      () =>
        existing
          ? this.prisma.dnsRecord.update({
              where: { id: existing.id },
              data: {
                deletedAt: null,
                ttlOverride: dto.ttlOverride ?? null,
                source: 'MANUAL',
                deviceId: null,
                ipAddressId: null,
              },
              select: DNS_RECORD_SELECT,
            })
          : this.prisma.dnsRecord.create({
              data: {
                domainId,
                name: dto.name,
                type: dto.type,
                value: dto.value,
                ttlOverride: dto.ttlOverride ?? null,
                source: 'MANUAL',
              },
              select: DNS_RECORD_SELECT,
            }),
      () => this.errors.conflict(RECORD_TAKEN),
    );
    return { ...record, deviceRole: null };
  }

  async updateRecord(zoneId: string, domainId: string, recordId: string, dto: UpdateDnsRecord) {
    const record = await this.findManualRecord(zoneId, domainId, recordId);
    if (dto.name !== undefined) {
      const name = dto.name;
      this.runRefinement((ctx) => validateDnsRecordName(record.type, name, ctx));
    }
    if (dto.value !== undefined) {
      const value = dto.value;
      this.runRefinement((ctx) => validateDnsRecordValue(record.type, value, ctx));
    }
    const updated = await conflictOnUniqueViolation(
      () =>
        this.prisma.dnsRecord.update({
          where: { id: record.id },
          data: {
            ...(dto.name !== undefined ? { name: dto.name } : {}),
            ...(dto.value !== undefined ? { value: dto.value } : {}),
            ...(dto.ttlOverride !== undefined ? { ttlOverride: dto.ttlOverride } : {}),
          },
          select: DNS_RECORD_SELECT,
        }),
      () => this.errors.conflict(RECORD_TAKEN),
    );
    return { ...updated, deviceRole: null };
  }

  /** Resolves to the deleted record for the caller's audit line. */
  async deleteRecord(zoneId: string, domainId: string, recordId: string) {
    const record = await this.findManualRecord(zoneId, domainId, recordId);
    await this.prisma.dnsRecord.update({ where: { id: record.id }, data: { deletedAt: new Date() } });
    return record;
  }

  private async findManualRecord(zoneId: string, domainId: string, recordId: string) {
    await this.getDomain(zoneId, domainId);
    const record = await this.prisma.dnsRecord.findUnique({ where: { id: recordId } });
    if (!record || record.deletedAt || record.domainId !== domainId) {
      throw this.errors.notFound('DNS record not found');
    }
    if (record.source !== 'MANUAL') {
      throw this.errors.badRequest('Only manual DNS records can be modified');
    }
    return record;
  }

  private runRefinement(fn: (ctx: z.RefinementCtx) => void): void {
    const issues: z.IssueData[] = [];
    fn({ addIssue: (issue) => issues.push(issue), path: [] });
    if (issues.length > 0) throw this.errors.badRequest(issues[0].message);
  }
}
