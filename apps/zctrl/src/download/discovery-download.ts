import { Readable } from 'node:stream';

import type { DiscoveryFlavor } from '@repo/utils';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { DISCOVERY_IMAGE_FILES, DISCOVERY_ISO_FILE } from '@repo/utils';
import { getErrorMessage } from '../common/error-utils.js';
import type { DiscoveryFetchRecorder, DiscoveryIsoRecorder } from './boot-fetch.recorders.js';
import { DiscoveryFileError, type DiscoveryFileService } from './discovery-file.service.js';
import { discoveryFilePath, discoveryRequestPath, fileExists, invalidDiscoverySegment } from './discovery-path.js';
import { APP_CLASS_NAME, armDownloadTimeout, sendDiscoveryFile, watchDiscoveryStream } from './discovery-stream.js';
import { getDiscoveryFileConfig } from './discovery.config.js';
import { logDebug, logError, logInfo, logWarning } from './download-logger.js';
import { discoveryDownloadParamsSchema } from './download.schema.js';
import { errorResponse } from './error-response.js';
import { extractMacFromRequest } from './extract-job-id.js';
import { firstHeaderValue, parseRangeHeader, type ByteRange } from './range-header.js';

// baked chains that predate flavors fetch the tree production served before the split, never the VM-only light one
export const LEGACY_ROUTE_FLAVOR: DiscoveryFlavor = 'full';

export interface DiscoveryDownloadDeps {
  discoveryService: DiscoveryFileService;
  recordFetch?: DiscoveryFetchRecorder;
  recordIso?: DiscoveryIsoRecorder;
}

export async function serveDiscoveryQueryDownload(
  deps: DiscoveryDownloadDeps,
  query: unknown,
  jobId: string,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const parsed = discoveryDownloadParamsSchema.safeParse(query ?? {});
  if (!parsed.success) {
    await reply.status(400).send(errorResponse(parsed.error.message));
    return;
  }

  await serveDiscoveryDownload(deps, LEGACY_ROUTE_FLAVOR, parsed.data.arch, parsed.data.filename, jobId, req, reply);
}

export async function serveDiscoveryDownload(
  deps: DiscoveryDownloadDeps,
  flavor: string,
  arch: string,
  filename: string,
  jobId: string,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  try {
    const startedAt = Date.now();
    const { safeFilename, relativePath } = discoveryRequestPath(flavor, arch, filename);
    const rangeHeader = firstHeaderValue(req.headers['range']);
    logInfo(
      `Discovery image request: ${relativePath} range=${rangeHeader ?? 'none'} job_id=${jobId || 'none'} mac=${extractMacFromRequest(req) ?? 'none'}`,
      { jobId, appClassName: APP_CLASS_NAME },
    );

    const fileConfig = getDiscoveryFileConfig();
    const invalidSegment = invalidDiscoverySegment(flavor, arch, fileConfig);
    if (invalidSegment !== null) {
      await reply.status(400).send(errorResponse(invalidSegment));
      return;
    }

    const filePath = discoveryFilePath(deps.discoveryService.discoveryDir, flavor, arch, safeFilename);

    const exists = await fileExists(filePath);
    if (!exists) {
      await reply.status(404).send(errorResponse('File not found'));
      return;
    }

    const fileSize = await deps.discoveryService.getFileSize(filePath);
    if (fileSize === null) {
      await reply.status(500).send(errorResponse('Unable to determine file size'));
      return;
    }

    await recordBootFetch(deps, jobId, req, safeFilename);

    let range: ByteRange | null = null;
    if (rangeHeader !== null) {
      range = parseRangeHeader(rangeHeader, fileSize);
      if (range === null && rangeHeader.startsWith('bytes=') && rangeHeader.slice(6).includes('-')) {
        logDebug(`Invalid Range header format: ${rangeHeader}`, { jobId, appClassName: APP_CLASS_NAME });
      }
    }

    logInfo(`Serving discovery file: ${relativePath} (${fileSize} bytes)`, {
      jobId,
      appClassName: APP_CLASS_NAME,
    });

    const source =
      range !== null
        ? Readable.from(
            deps.discoveryService.streamFile(filePath, {
              fileSize,
              startByte: range.startByte,
              endByte: range.endByte,
            }),
          )
        : Readable.from(deps.discoveryService.streamFile(filePath, { fileSize }));

    const stream = watchDiscoveryStream(reply, relativePath, jobId, startedAt);
    armDownloadTimeout(reply, source, stream, fileConfig.discoveryDownloadTimeout);

    await sendDiscoveryFile(reply, source, range, fileSize, safeFilename);
  } catch (e) {
    if (e instanceof DiscoveryFileError) {
      logError(`Discovery file error: ${e.message}`, { jobId, appClassName: APP_CLASS_NAME });
      await reply.status(500).send(errorResponse(e.message));
      return;
    }
    const message = e instanceof Error ? e.message : String(e);
    logError(`Error in download request: ${message}`, { jobId, appClassName: APP_CLASS_NAME });
    await reply.status(500).send(errorResponse(message));
  }
}

// a marker write must never keep an image from being served
async function recordBootFetch(
  deps: DiscoveryDownloadDeps,
  jobId: string,
  req: FastifyRequest,
  filename: string,
): Promise<void> {
  try {
    if (filename === DISCOVERY_ISO_FILE) {
      if (jobId !== '' && deps.recordIso) await deps.recordIso(jobId);
      return;
    }
    if (!DISCOVERY_IMAGE_FILES.includes(filename)) return;
    const mac = extractMacFromRequest(req);
    if (mac !== null && deps.recordFetch) await deps.recordFetch(jobId, mac, filename);
  } catch (error) {
    logWarning(`boot fetch marker write failed for ${filename}: ${getErrorMessage(error)}`, {
      jobId,
      appClassName: APP_CLASS_NAME,
    });
  }
}
