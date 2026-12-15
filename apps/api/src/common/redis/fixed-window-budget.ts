import type { Redis } from 'ioredis';
import { getErrorMessage } from 'src/common/error-utils';
import { ThrottlerException } from 'src/common/errors/throttler.exception';
import { LoggerService } from 'src/logger/logger.service';

interface FixedWindow {
  key: string;
  windowSeconds: number;
  logTag: string;
}

/** Every helper fails open and warns: a throttle outage must never block the gated action. */
export async function readFixedWindowCount(
  redis: Redis,
  logger: LoggerService,
  params: Pick<FixedWindow, 'key' | 'logTag'>,
): Promise<number> {
  try {
    return Number((await redis.get(params.key)) ?? 0);
  } catch (error) {
    logger.warn(`${params.logTag} throttle read failed, failing open: ${getErrorMessage(error)}`);
    return 0;
  }
}

// SET NX EX + INCR in one MULTI so the key never exists without a TTL; a TTL-less counter never resets and
// locks the caller out for good.
export async function recordFixedWindowHit(
  redis: Redis,
  logger: LoggerService,
  params: FixedWindow,
): Promise<number | null> {
  const { key, windowSeconds, logTag } = params;
  try {
    const replies = await redis.multi().set(key, 0, 'EX', windowSeconds, 'NX').incr(key).exec();
    const failed = replies?.find(([error]) => error !== null);
    if (!replies || failed) {
      logger.warn(
        `${logTag} throttle record failed, failing open: ${failed ? getErrorMessage(failed[0]) : 'transaction aborted'}`,
      );
      return null;
    }
    return Number(replies[1]?.[1]);
  } catch (error) {
    logger.warn(`${logTag} throttle record failed, failing open: ${getErrorMessage(error)}`);
    return null;
  }
}

/** Counts this request and throws past `max`. */
export async function consumeFixedWindowBudget(
  redis: Redis,
  logger: LoggerService,
  params: FixedWindow & { max: number },
): Promise<boolean> {
  const count = await recordFixedWindowHit(redis, logger, params);
  if (count !== null && count > params.max) throw new ThrottlerException();
  return true;
}
