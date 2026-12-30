import { Inject, Injectable } from '@nestjs/common';
import type { DhcpLease } from '@repo/api-client';
import { DhcpLeaseReader } from '@repo/device-domain';
import { ipInCidr } from '@repo/utils';
import type Redis from 'ioredis';
import { Logger } from 'src/common/decorators/logger.decorator';
import { REDIS_CLIENT } from 'src/common/redis';
import { LoggerService } from 'src/logger/logger.service';

// Revoking writes a marker the zone controller drains on reconcile.
@Injectable()
export class DhcpLeaseReaderService {
  private readonly reader: DhcpLeaseReader;

  constructor(
    @Inject(REDIS_CLIENT) redis: Redis,
    @Logger(DhcpLeaseReaderService.name) private readonly logger: LoggerService,
  ) {
    this.reader = new DhcpLeaseReader(redis, (message) => this.logger.warn(message));
  }

  async listLeasesForPrefix(zoneId: string, cidr: string): Promise<DhcpLease[]> {
    const leases = await this.listLeasesForZone(zoneId);
    return leases.filter((lease) => ipInCidr(lease.ip, cidr));
  }

  async listLeasesForZone(zoneId: string): Promise<DhcpLease[]> {
    return this.reader.listForZone(zoneId);
  }

  /** The revocation marker is load-bearing: the engine only re-reads the store on hydrate, so
   * deleting the key alone leaves a running server honoring the address from memory. */
  async revokeLease(zoneId: string, ip: string): Promise<DhcpLease | null> {
    const removed = await this.reader.revokeForZone(zoneId, ip);
    if (removed === null) return null;
    this.logger.log(`DHCP lease ${ip} revoked in zone ${zoneId}`);
    return removed;
  }
}
