import type {
  PluginZoneRedisCredential,
  PluginZoneRedisCredentialRecord,
  PluginZoneRedisCredentialWriteOutcome,
} from '@hydrahost/plugin-sdk';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ZoneRedisCredentialEncryptor, decryptZoneRedisCredential, encryptZoneRedisCredential } from '@repo/crypto';
import { Logger } from 'src/common/decorators/logger.decorator';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';

/** The feature flag, shared with the other writer, and the base64 key of the Redis credential columns. */
export const ZONE_BRIDGE_SETUP_ENABLED = 'ZONE_BRIDGE_SETUP_ENABLED';
export const ZONE_REDIS_CREDENTIAL_KEY = 'ZONE_REDIS_CREDENTIAL_KEY';

const CREDENTIAL_COLUMNS = {
  redisUrlEncrypted: true,
  redisPrefixEncrypted: true,
  redisEncryptionKeyEncrypted: true,
} as const;

// Stores a zone's Redis credential in its `ZoneBridgeSetup` record under ZONE_REDIS_CREDENTIAL_KEY, the only zone key
// this app holds. Dormant with a boot warning when the flag or key is unset; a malformed key stops the boot.
@Injectable()
export class HostPluginZoneRedisCredentialRecord implements PluginZoneRedisCredentialRecord {
  private readonly encryptor: ZoneRedisCredentialEncryptor | null;

  constructor(
    private readonly prisma: PrismaClient,
    configService: ConfigService,
    @Logger(HostPluginZoneRedisCredentialRecord.name) logger: LoggerService,
  ) {
    const enabled = configService.get(ZONE_BRIDGE_SETUP_ENABLED) === 'true';
    const keyB64 = configService.get<string>(ZONE_REDIS_CREDENTIAL_KEY);
    if (enabled && keyB64) {
      // A malformed key throws here and stops the boot.
      this.encryptor = new ZoneRedisCredentialEncryptor(keyB64);
    } else {
      this.encryptor = null;
      logger.warn(
        `${enabled ? `${ZONE_REDIS_CREDENTIAL_KEY} is not set` : `${ZONE_BRIDGE_SETUP_ENABLED} is not "true"`}: the zone Redis credential is not stored in the zone setup record`,
      );
    }
  }

  // No authz by design: the trust boundary is documented on the PLUGIN_ZONE_REDIS_CREDENTIAL_RECORD SDK token.
  async read(zoneId: string): Promise<PluginZoneRedisCredential | null> {
    if (this.encryptor === null) return null;
    const row = await this.prisma.zoneBridgeSetup.findFirst({
      where: { zoneId, revokedAt: null },
      select: CREDENTIAL_COLUMNS,
    });
    if (row === null) return null;
    return decryptZoneRedisCredential(this.encryptor, zoneId, row);
  }

  async writeIfEmpty(
    zoneId: string,
    credential: PluginZoneRedisCredential,
  ): Promise<PluginZoneRedisCredentialWriteOutcome> {
    if (this.encryptor === null) return 'not_configured';
    const row = await this.prisma.zoneBridgeSetup.findFirst({
      where: { zoneId, revokedAt: null },
      select: { ...CREDENTIAL_COLUMNS, keyVersion: true },
    });
    if (row === null) return 'no_record';
    if (row.redisUrlEncrypted !== null) return 'exists';

    // The row's keyVersion is reused as it is, and the write is conditional on it and on the credential still being
    // empty: a retry, a second writer or a revocation in between leaves what is stored untouched.
    const { count } = await this.prisma.zoneBridgeSetup.updateMany({
      where: {
        zoneId,
        revokedAt: null,
        keyVersion: row.keyVersion,
        redisUrlEncrypted: null,
        redisPrefixEncrypted: null,
        redisEncryptionKeyEncrypted: null,
      },
      data: encryptZoneRedisCredential(this.encryptor, zoneId, {
        redisUrl: credential.redisUrl,
        redisPrefix: credential.redisPrefix,
        redisEncryptionKey: credential.redisEncryptionKey,
      }),
    });
    if (count === 1) return 'stored';
    // Lost a race: report what is there now.
    const now = await this.prisma.zoneBridgeSetup.findFirst({
      where: { zoneId, revokedAt: null },
      select: { redisUrlEncrypted: true },
    });
    return now === null ? 'no_record' : 'exists';
  }
}
