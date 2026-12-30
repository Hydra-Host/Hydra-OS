import { PLUGIN_EVENT_BUS, type PluginEventBus } from '@hydrahost/plugin-sdk';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';

import { DesignationOperatorPolicy, OPERATOR_POLICY } from 'src/common/authz/operator-policy';
import { ContextService } from 'src/common/context/context.service';
import { DeviceSecretAuditService } from 'src/device-secret/device-secret-audit.service';
import { DeviceSecretService } from 'src/device-secret/device-secret.service';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { ZoneCryptoConfig } from 'src/zone-crypto/zone-crypto.config';
import { ZoneCryptoRepository } from 'src/zone-crypto/zone-crypto.repository';
import { ZoneRegistrationTokenService } from 'src/zone-crypto/zone-registration-token.service';
import { ZoneRedisAclService } from 'src/zones/zone-redis-acl.service';

import { loggerToken, scriptLoggerProviders } from './script-logger.providers';

const loggerTokenProviders = scriptLoggerProviders();

@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true })],
  providers: [
    ContextService,
    { provide: OPERATOR_POLICY, useClass: DesignationOperatorPolicy },
    ...loggerTokenProviders,
    {
      provide: PrismaClient,
      useFactory: (config: ConfigService) =>
        new PrismaClient({ adapter: new PrismaPg({ connectionString: config.getOrThrow<string>('DATABASE_URL') }) }),
      inject: [ConfigService],
    },
    {
      provide: ZoneCryptoConfig,
      useFactory: (config: ConfigService, logger: LoggerService) => new ZoneCryptoConfig(config, logger),
      inject: [ConfigService, loggerToken(ZoneCryptoConfig.name)],
    },
    {
      provide: ZoneCryptoRepository,
      useFactory: (prisma: PrismaClient) => new ZoneCryptoRepository(prisma),
      inject: [PrismaClient],
    },
    {
      provide: DeviceSecretAuditService,
      useFactory: (prisma: PrismaClient, logger: LoggerService, contextService: ContextService) =>
        new DeviceSecretAuditService(prisma, logger, contextService),
      inject: [PrismaClient, loggerToken(DeviceSecretAuditService.name), ContextService],
    },
    {
      provide: DeviceSecretService,
      useFactory: (
        prisma: PrismaClient,
        zoneCryptoConfig: ZoneCryptoConfig,
        zoneCryptoRepository: ZoneCryptoRepository,
        audit: DeviceSecretAuditService,
        logger: LoggerService,
      ) => new DeviceSecretService(prisma, zoneCryptoConfig, zoneCryptoRepository, audit, logger),
      inject: [
        PrismaClient,
        ZoneCryptoConfig,
        ZoneCryptoRepository,
        DeviceSecretAuditService,
        loggerToken(DeviceSecretService.name),
      ],
    },
    {
      provide: ZoneRegistrationTokenService,
      useFactory: (
        prisma: PrismaClient,
        repository: ZoneCryptoRepository,
        contextService: ContextService,
        logger: LoggerService,
        zoneRedisAcl: Pick<ZoneRedisAclService, 'issueOnFirstRegistration'>,
        eventBus: Pick<PluginEventBus, 'emit'>,
      ) => new ZoneRegistrationTokenService(prisma, repository, contextService, logger, zoneRedisAcl, eventBus),
      inject: [
        PrismaClient,
        ZoneCryptoRepository,
        ContextService,
        loggerToken(ZoneRegistrationTokenService.name),
        ZoneRedisAclService,
        PLUGIN_EVENT_BUS,
      ],
    },
    // sim zone users come from seed-sim-redis-acl, and no plugin runs in this process
    { provide: ZoneRedisAclService, useValue: { issueOnFirstRegistration: () => Promise.resolve(null) } },
    { provide: PLUGIN_EVENT_BUS, useValue: { emit: () => undefined } },
  ],
})
export class SimSeedModule {}
