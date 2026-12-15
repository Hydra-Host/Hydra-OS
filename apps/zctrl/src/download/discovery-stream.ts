import type { Readable } from 'node:stream';

import type { FastifyReply } from 'fastify';

import { logWarning } from './download-logger.js';
import type { ByteRange } from './range-header.js';

export const APP_CLASS_NAME = 'routes-discovery';
const OCTET_STREAM = 'application/octet-stream';

export interface WatchedStream {
  abortedBy: (reason: string) => void;
}

// access logs fire only on finish: log dropped transfers, naming the zone controller when its own timeout ended them
export function watchDiscoveryStream(
  reply: FastifyReply,
  relativePath: string,
  jobId: string,
  startedAt: number,
): WatchedStream {
  let zctrlAbort: string | null = null;
  const abortedBy = (reason: string): void => {
    zctrlAbort = reason;
  };
  const raw = reply.raw ?? null;
  if (raw === null) return { abortedBy };
  const socket = raw.socket ?? null;
  const writtenAtStart = socket?.bytesWritten ?? 0;
  raw.once('close', () => {
    if (raw.writableFinished) return;
    const bytesWritten = (socket?.bytesWritten ?? 0) - writtenAtStart;
    const elapsedSeconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    const ending = zctrlAbort === null ? 'abandoned by the client' : `aborted by the zone controller (${zctrlAbort})`;
    logWarning(`Discovery image stream ${ending}: ${relativePath} after ${bytesWritten} bytes (${elapsedSeconds}s)`, {
      jobId,
      appClassName: APP_CLASS_NAME,
    });
  });
  return { abortedBy };
}

export function armDownloadTimeout(
  reply: FastifyReply,
  source: Readable,
  stream: WatchedStream,
  timeoutSeconds: number,
): void {
  if (timeoutSeconds > 0) {
    const budgetMs = timeoutSeconds * 1000;
    const socket = reply.raw?.socket ?? null;
    let cancel: () => void = () => {};
    if (socket !== null) {
      let lastWritten = socket.bytesWritten;
      let lastProgressAt = Date.now();
      const interval = setInterval(
        () => {
          if (socket.bytesWritten !== lastWritten) {
            lastWritten = socket.bytesWritten;
            lastProgressAt = Date.now();
          } else if (Date.now() - lastProgressAt >= budgetMs) {
            clearInterval(interval);
            stream.abortedBy(`idle timeout: no send progress for ${timeoutSeconds}s`);
            source.destroy(new Error(`Idle timeout: no send progress for ${timeoutSeconds}s`));
          }
        },
        Math.max(1000, Math.min(budgetMs, 5000)),
      );
      interval.unref?.();
      cancel = (): void => clearInterval(interval);
    } else {
      const timer = setTimeout(() => {
        stream.abortedBy(`absolute timeout: download exceeded ${timeoutSeconds}s`);
        source.destroy(new Error(`Absolute timeout: download exceeded ${timeoutSeconds}s`));
      }, budgetMs);
      timer.unref?.();
      cancel = (): void => clearTimeout(timer);
    }
    source.once('end', cancel);
    source.once('close', cancel);
    source.once('error', cancel);
  }
}

export async function sendDiscoveryFile(
  reply: FastifyReply,
  source: Readable,
  range: ByteRange | null,
  fileSize: number,
  safeFilename: string,
): Promise<void> {
  if (range !== null) {
    const rangeSize = range.endByte - range.startByte + 1;
    await reply
      .status(206)
      .header('content-type', OCTET_STREAM)
      .header('content-range', `bytes ${range.startByte}-${range.endByte}/${fileSize}`)
      .header('content-length', String(rangeSize))
      .header('content-disposition', `attachment; filename=${safeFilename}`)
      .send(source);
    return;
  }

  await reply
    .status(200)
    .header('content-type', OCTET_STREAM)
    .header('content-length', String(fileSize))
    .header('accept-ranges', 'bytes')
    .header('content-disposition', `attachment; filename=${safeFilename}`)
    .send(source);
}
