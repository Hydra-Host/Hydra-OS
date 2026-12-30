import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';

import { DesignationOperatorPolicy, OPERATOR_POLICY } from 'src/common/authz/operator-policy';
import { ContextService } from 'src/common/context/context.service';
import { EventLogRepository } from 'src/event-log/event-log.repository';
import { EventLogService } from 'src/event-log/event-log.service';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';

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
      provide: EventLogRepository,
      useFactory: (prisma: PrismaClient) => new EventLogRepository(prisma),
      inject: [PrismaClient],
    },
    {
      provide: EventLogService,
      useFactory: (repository: EventLogRepository, logger: LoggerService, contextService: ContextService) =>
        new EventLogService(repository, logger, contextService),
      inject: [EventLogRepository, loggerToken(EventLogService.name), ContextService],
    },
  ],
})
export class BiosCaptureSessionModule {}
