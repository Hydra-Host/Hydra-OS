import { Injectable } from '@nestjs/common';
import { sealDeterministic, zoneConfigAtomAad } from '@repo/crypto';
import { Buffer } from 'node:buffer';
import { Logger } from 'src/common/decorators/logger.decorator';
import {
  ConfigAtomWriter,
  DHCP_ZONE_CONFIG_KEY,
  TTL_DHCP_CONFIG_SECONDS,
  dhcpConfig,
  type AtomWriteResult,
} from 'src/common/redis';
import { LoggerService } from 'src/logger/logger.service';
import { ZoneCryptoConfig } from 'src/zone-crypto/zone-crypto.config';
import { ZoneCryptoRepository } from 'src/zone-crypto/zone-crypto.repository';
import {
  DhcpAtomSchema,
  DhcpZoneOpsAtomSchema,
  withoutSeal,
  type DhcpAtom,
  type DhcpAtomPlain,
  type DhcpAtomSeal,
  type DhcpZoneOpsAtom,
} from './dhcp-atom.schema';

/** Seals the plain fields of one prefix's record for one zone. Deterministic: equal fields give a byte-equal seal. */
export interface DhcpSealer {
  zoneKeyId: string;
  keyGen: number;
  seal(prefixId: string, plain: DhcpAtomPlain): DhcpAtomSeal;
}

interface SealTarget {
  hubPriv: Buffer;
  zonePub: Buffer;
  zoneKeyId: string;
  keyGen: number;
}

// Key shape is a hub to zone controller wire contract: the zone controller SCANs `{zoneUuid}:prefix:*:config:dhcp`.
@Injectable()
export class DhcpConfigRedisWriterService {
  constructor(
    private readonly atomWriter: ConfigAtomWriter,
    private readonly zoneCryptoConfig: ZoneCryptoConfig,
    private readonly zoneCryptoRepository: ZoneCryptoRepository,
    @Logger(DhcpConfigRedisWriterService.name)
    private readonly logger: LoggerService,
  ) {}

  /** The sealer of this zone, or null when the zone is not enrolled or the hub key is dormant. */
  async sealerFor(zoneId: string): Promise<DhcpSealer | null> {
    const target = await this.sealTarget(zoneId);
    if (target === null) return null;
    return {
      zoneKeyId: target.zoneKeyId,
      keyGen: target.keyGen,
      seal: (prefixId, plain) => this.sealPlain(target, zoneId, dhcpConfig(prefixId), plain),
    };
  }

  async set(zoneId: string, prefixId: string, value: DhcpAtom): Promise<AtomWriteResult> {
    const key = dhcpConfig(prefixId);
    const plain = withoutSeal(value);
    const sealer = await this.sealerFor(zoneId);
    const published: DhcpAtom = sealer === null ? plain : { ...plain, seal: sealer.seal(prefixId, plain) };
    const result = await this.atomWriter.writeAtomJson(
      zoneId,
      key,
      published,
      DhcpAtomSchema,
      TTL_DHCP_CONFIG_SECONDS,
      { request_id: null },
    );
    if (!result.written) {
      this.logger.log(`Skipped DHCP config write (${result.reason}) for prefix ${prefixId} (key=${key})`);
      return result;
    }
    this.logger.log(
      `Wrote DHCP config envelope for prefix ${prefixId} (key=${key}, mode=${value.mode}, subnet=${value.subnet})`,
    );
    return result;
  }

  private async sealTarget(zoneId: string): Promise<SealTarget | null> {
    const hubPriv = this.zoneCryptoConfig.privateKey;
    if (hubPriv === null) return null;
    const enrollment = await this.zoneCryptoRepository.findEnrollmentByZoneId(zoneId);
    if (!enrollment) return null;
    return {
      hubPriv,
      zonePub: Buffer.from(enrollment.zonePub),
      zoneKeyId: enrollment.id,
      keyGen: enrollment.generation,
    };
  }

  private sealPlain(target: SealTarget, zoneId: string, atomKey: string, plain: DhcpAtomPlain): DhcpAtomSeal {
    const plaintext = Buffer.from(JSON.stringify(plain), 'utf8');
    const aad = zoneConfigAtomAad({ zoneId, zoneKeyId: target.zoneKeyId, keyGen: target.keyGen, atomKey });
    const sealed = sealDeterministic(target.hubPriv, target.zonePub, plaintext, aad);
    return {
      zoneKeyId: target.zoneKeyId,
      keyGen: target.keyGen,
      ephPub: sealed.ephPub.toString('base64'),
      ciphertext: sealed.ciphertext.toString('base64'),
      tag: sealed.tag.toString('base64'),
    };
  }

  async clear(zoneId: string, prefixId: string): Promise<void> {
    const key = dhcpConfig(prefixId);
    await this.atomWriter.delKey(zoneId, key);
    this.logger.log(`Cleared DHCP config for prefix ${prefixId} (key=${zoneId}:${key})`);
  }

  async setZoneOps(zoneId: string, value: DhcpZoneOpsAtom): Promise<AtomWriteResult> {
    const result = await this.atomWriter.writeAtomJson(
      zoneId,
      DHCP_ZONE_CONFIG_KEY,
      value,
      DhcpZoneOpsAtomSchema,
      TTL_DHCP_CONFIG_SECONDS,
      { request_id: null },
    );
    if (!result.written) {
      this.logger.log(`Skipped DHCP zone ops write (${result.reason}) for zone ${zoneId}`);
      return result;
    }
    this.logger.log(`Wrote DHCP zone ops envelope for zone ${zoneId} (leaderPollMs=${value.leaderPollMs})`);
    return result;
  }

  async clearZoneOps(zoneId: string): Promise<void> {
    await this.atomWriter.delKey(zoneId, DHCP_ZONE_CONFIG_KEY);
    this.logger.log(`Cleared DHCP zone ops for zone ${zoneId}`);
  }
}
