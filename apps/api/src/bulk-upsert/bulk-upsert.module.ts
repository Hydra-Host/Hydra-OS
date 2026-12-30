import { Module } from '@nestjs/common';

import { BulkUpsertController } from './bulk-upsert.controller';
import { BulkUpsertService } from './bulk-upsert.service';

@Module({
  controllers: [BulkUpsertController],
  providers: [BulkUpsertService],
})
export class BulkUpsertModule {}
