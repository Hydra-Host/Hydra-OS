import { stat } from 'node:fs/promises';

import { Controller, Get, Inject, Optional, Param, Query, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { JobIdService } from '../common/job-id.service.js';
import { apiDoc } from '../docs/api-doc.js';
import { inventoryDiscoveryImages, type FileStat } from '../startup/discovery-image-assert.js';
import {
  DISCOVERY_FETCH_RECORDER,
  DISCOVERY_ISO_RECORDER,
  type DiscoveryFetchRecorder,
  type DiscoveryIsoRecorder,
} from './boot-fetch.recorders.js';
import {
  LEGACY_ROUTE_FLAVOR,
  serveDiscoveryDownload,
  serveDiscoveryQueryDownload,
  type DiscoveryDownloadDeps,
} from './discovery-download.js';
import { DiscoveryFileService } from './discovery-file.service.js';
import { discoveryInventoryResponseSchema } from './discovery-inventory.schema.js';
import { APP_CLASS_NAME } from './discovery-stream.js';
import { getDiscoveryFileConfig } from './discovery.config.js';
import { logError } from './download-logger.js';
import { discoveryDownloadParamsSchema } from './download.schema.js';
import { errorResponse } from './error-response.js';
import { extractJobIdFromRequest } from './extract-job-id.js';

const discoveryFileResponses = {
  200: 'Discovery boot file',
  206: 'Requested byte range of the discovery boot file',
};

apiDoc({
  method: 'get',
  path: '/api/discovery/inventory',
  summary: 'Inventory of the served discovery boot files',
  responses: {
    200: {
      name: 'DiscoveryInventoryResponse',
      schema: discoveryInventoryResponseSchema,
      description: 'Per flavor and architecture file inventory',
    },
  },
});
apiDoc({
  method: 'get',
  path: '/api/discovery',
  summary: 'Download a discovery boot file of the full flavor',
  query: { name: 'DiscoveryDownloadParams', schema: discoveryDownloadParamsSchema },
  contentType: 'application/octet-stream',
  responses: discoveryFileResponses,
});
apiDoc({
  method: 'get',
  path: '/api/discovery/<flavor>/<arch>/<filename>',
  summary: 'Download a discovery boot file of a flavor',
  contentType: 'application/octet-stream',
  responses: discoveryFileResponses,
});
apiDoc({
  method: 'get',
  path: '/api/discovery/<arch>/<filename>',
  summary: 'Download a discovery boot file of the full flavor',
  contentType: 'application/octet-stream',
  responses: discoveryFileResponses,
});

@Controller()
export class DiscoveryController {
  constructor(
    private readonly jobIdService: JobIdService,
    private readonly discoveryService: DiscoveryFileService,
    @Optional()
    @Inject(DISCOVERY_FETCH_RECORDER)
    private readonly recordFetch?: DiscoveryFetchRecorder,
    @Optional()
    @Inject(DISCOVERY_ISO_RECORDER)
    private readonly recordIso?: DiscoveryIsoRecorder,
  ) {}

  // TS-only (no Python parity equivalent). Returns RELATIVE flavor/arch/name only — never the absolute discoveryDir path (unauthenticated surface; see zctrl-status.service.ts no-leak convention).
  @Get('api/discovery/inventory')
  async inventory(@Req() req: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    const jobId = extractJobIdFromRequest(req);
    await this.jobIdService.run(jobId, async () => {
      try {
        const baseDir = this.discoveryService.discoveryDir;
        const statFile: FileStat = async (path) => {
          try {
            const s = await stat(path);
            return { present: s.isFile(), sizeBytes: s.size, mtimeMs: Math.trunc(s.mtimeMs) };
          } catch {
            return { present: false, sizeBytes: 0, mtimeMs: 0 };
          }
        };
        const fileConfig = getDiscoveryFileConfig();
        const architectures = await inventoryDiscoveryImages(
          { discoveryDir: baseDir, flavors: fileConfig.flavors, architectures: fileConfig.architectures },
          statFile,
        );
        await reply.status(200).send(discoveryInventoryResponseSchema.parse({ architectures }));
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        logError(`Error in inventory request: ${message}`, { jobId, appClassName: APP_CLASS_NAME });
        await reply.status(500).send(errorResponse(message));
      }
    });
  }

  @Get('api/discovery')
  async downloadFile(@Query() query: unknown, @Req() req: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    const jobId = extractJobIdFromRequest(req);
    await this.jobIdService.run(jobId, () =>
      serveDiscoveryQueryDownload(this.downloadDeps(), query, jobId, req, reply),
    );
  }

  @Get('api/discovery/:flavor/:arch/:filename')
  async downloadFileByFlavorPath(
    @Param('flavor') flavor: string,
    @Param('arch') arch: string,
    @Param('filename') filename: string,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const jobId = extractJobIdFromRequest(req);
    await this.jobIdService.run(jobId, () =>
      serveDiscoveryDownload(this.downloadDeps(), flavor, arch, filename, jobId, req, reply),
    );
  }

  @Get('api/discovery/:arch/:filename')
  async downloadFileByPath(
    @Param('arch') arch: string,
    @Param('filename') filename: string,
    @Req() req: FastifyRequest,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const jobId = extractJobIdFromRequest(req);
    await this.jobIdService.run(jobId, () =>
      serveDiscoveryDownload(this.downloadDeps(), LEGACY_ROUTE_FLAVOR, arch, filename, jobId, req, reply),
    );
  }

  private downloadDeps(): DiscoveryDownloadDeps {
    return { discoveryService: this.discoveryService, recordFetch: this.recordFetch, recordIso: this.recordIso };
  }
}
