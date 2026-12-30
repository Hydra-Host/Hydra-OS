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

/** Seconds until the window of `key` ends; a window that is over or ends within a second gives 1, and a read error or a key without a TTL falls back to the whole window. */
export async function readRetryAfterSeconds(
  redis: Redis,
  logger: LoggerService,
  params: Pick<FixedWindow, 'key' | 'windowSeconds' | 'logTag'>,
): Promise<number> {
  try {
    const ttl = await redis.ttl(params.key);
    if (ttl === -2 || ttl === 0) return 1;
    return ttl >= 1 ? ttl : params.windowSeconds;
  } catch (error) {
    logger.warn(`${params.logTag} throttle ttl read failed, using the whole window: ${getErrorMessage(error)}`);
    return params.windowSeconds;
  }
}

/** Counts this request and throws past `max`, naming the limit and the time left in the window. */
export async function consumeFixedWindowBudget(
  redis: Redis,
  logger: LoggerService,
  params: FixedWindow & { max: number },
): Promise<boolean> {
  const count = await recordFixedWindowHit(redis, logger, params);
  if (count !== null && count > params.max) {
    throw new ThrottlerException({
      limit: params.max,
      windowSeconds: params.windowSeconds,
      retryAfterSeconds: await readRetryAfterSeconds(redis, logger, params),
      firstRefusal: count === params.max + 1,
    });
  }
  return true;
}
