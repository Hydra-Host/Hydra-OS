import { deviceLanChannel } from '../../common/redis/redis-keys';
import { coerceIntStrict, splitLines } from './sol-ipmi-output';
import { SolPrerequisiteError } from './sol-prerequisite.error';
import type { SolCommandContext, SolProvisioningCache } from './sol-provisioning.types';

import type { IPMIDevice } from '@repo/ipmi';

const FALLBACK_CHANNELS: readonly number[] = [1, 2, 3, 6, 7, 8, 0];

export async function discoverChannel(
  ctx: SolCommandContext,
  cache: SolProvisioningCache,
  cacheTtlSeconds: number,
  device: IPMIDevice,
  deviceId: string | null,
): Promise<number> {
  if (deviceId) {
    const cached = await cache.get(deviceLanChannel(deviceId), ctx.jobId);
    if (cached !== null) {
      await ctx.logger.debug(`Cached LAN channel for device ${deviceId}: ${cached}`, {
        jobId: ctx.jobId,
      });
      return coerceIntStrict(cached, cached);
    }
  }

  let channel = await channelInfoThis(ctx, device);
  if (channel !== null) {
    if (deviceId) {
      await cache.set(deviceLanChannel(deviceId), String(channel), cacheTtlSeconds, ctx.jobId);
    }
    return channel;
  }

  await ctx.logger.warning('channel info 0x0e failed; falling back to lan print iteration', { jobId: ctx.jobId });
  channel = await channelByLanPrint(ctx, device);
  if (channel !== null) {
    if (deviceId) {
      await cache.set(deviceLanChannel(deviceId), String(channel), cacheTtlSeconds, ctx.jobId);
    }
    return channel;
  }

  throw new SolPrerequisiteError(
    `Unable to discover LAN channel for ${device.ip}. Both 'channel info 0x0e' and 'lan print' iteration failed.`,
  );
}

async function channelInfoThis(ctx: SolCommandContext, device: IPMIDevice): Promise<number | null> {
  const result = await ctx.runRaw(device, ['channel', 'info', '0x0e']);
  await ctx.logger.debug(`channel info 0x0e result: ok=${result.ok} stdout=${JSON.stringify(result.stdout)}`, {
    jobId: ctx.jobId,
  });

  if (!result.ok) {
    return null;
  }

  const match = /^Channel 0x([0-9a-fA-F]+) info:/m.exec(result.stdout);
  if (match !== null && match[1] !== undefined) {
    return Number.parseInt(match[1], 16);
  }
  return null;
}

async function channelByLanPrint(ctx: SolCommandContext, device: IPMIDevice): Promise<number | null> {
  for (const ch of FALLBACK_CHANNELS) {
    const result = await ctx.runRaw(device, ['lan', 'print', String(ch)]);
    if (!result.ok) {
      continue;
    }

    for (const line of splitLines(result.stdout)) {
      if (line.trim().startsWith('IP Address') && line.includes(':')) {
        const colonIdx = line.indexOf(':');
        const ipValue = line.slice(colonIdx + 1).trim();
        if (ipValue === device.ip) {
          await ctx.logger.debug(`lan print matched channel ${ch} to ${device.ip}`, {
            jobId: ctx.jobId,
          });
          return ch;
        }
      }
    }
  }
  return null;
}
