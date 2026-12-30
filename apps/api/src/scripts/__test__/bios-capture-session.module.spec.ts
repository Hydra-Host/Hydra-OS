import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';

import { EventLogService } from '../../event-log/event-log.service';
import { PrismaClient } from '../../prisma/prisma.client';
import { BiosCaptureSessionModule } from '../bios-capture-session.module';

describe('BiosCaptureSessionModule', () => {
  it('resolves the event log service that the capture session writes through', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [BiosCaptureSessionModule] })
      .overrideProvider(PrismaClient)
      .useValue({ onModuleInit: () => undefined, onModuleDestroy: () => undefined })
      .compile();

    expect(moduleRef.get(EventLogService)).toBeInstanceOf(EventLogService);

    await moduleRef.close();
  });
});
