import { Controller, Req } from '@nestjs/common';
import { contract } from '@repo/api-client';
import { TsRestHandler, tsRestHandler } from '@ts-rest/nest';
import type { Request } from 'express';

import { BulkUpsertService } from './bulk-upsert.service';

@Controller()
export class BulkUpsertController {
  constructor(private readonly bulkUpsertService: BulkUpsertService) {}

  @TsRestHandler(contract.bulkUpsertTable)
  async bulkUpsertTable(@Req() req: Request) {
    return tsRestHandler(contract.bulkUpsertTable, async ({ params }) => {
      // the body is not parsed: the request stream itself feeds COPY
      const result = await this.bulkUpsertService.upsert(params.table, req);
      return { status: 200 as const, body: result };
    });
  }
}
