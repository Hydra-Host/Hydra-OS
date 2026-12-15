import { randomBytes } from 'node:crypto';
import { chmod, chown, mkdir, open, rename, unlink } from 'node:fs/promises';
import { basename, dirname } from 'node:path';

import { getErrorMessage } from '@repo/utils';

import { logWarning } from '../../logger';

/** Writes a config file through a temp file and a rename, so telegraf never loads half of it. */
export async function writeConfAtomic(
  final: string,
  content: string,
  options: { readonly mode: number; readonly gid: number; readonly context?: { appClassName: string; jobId?: string } },
): Promise<void> {
  const finalDir = dirname(final);
  const finalName = basename(final);
  await mkdir(finalDir, { recursive: true, mode: 0o755 });

  const tmpPath = `${finalDir}/.${finalName}.${randomBytes(8).toString('hex')}.tmp`;
  let renamed = false;
  try {
    const handle = await open(tmpPath, 'w', options.mode);
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(tmpPath, options.mode);
    // a root manager owns the file, so telegraf reads it through the group; unprivileged, both run as one user
    if (process.getuid?.() === 0) await chown(tmpPath, -1, options.gid);
    await rename(tmpPath, final);
    renamed = true;
  } finally {
    if (!renamed) {
      try {
        await unlink(tmpPath);
      } catch (error) {
        logWarning(`telegraf config tmp file cleanup failed: ${getErrorMessage(error)}`, options.context);
      }
    }
  }
}
