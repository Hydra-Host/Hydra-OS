import type { Redis } from 'ioredis';
import { readFixedWindowCount, recordFixedWindowHit } from 'src/common/redis/fixed-window-budget';
import { LoggerService } from 'src/logger/logger.service';

export const PHONE_HOME_AUTH_FAILURE_MAX = 30;
export const PHONE_HOME_AUTH_FAILURE_WINDOW_SECONDS = 60;

const LOG_TAG = 'phone-home auth';

function authFailureKey(ip: string): string {
  return `phone-home:auth-fail:${ip}`;
}

export async function isOverAuthFailureBudget(redis: Redis, logger: LoggerService, ip: string): Promise<boolean> {
  const count = await readFixedWindowCount(redis, logger, { key: authFailureKey(ip), logTag: LOG_TAG });
  return count >= PHONE_HOME_AUTH_FAILURE_MAX;
}

export async function recordAuthFailure(redis: Redis, logger: LoggerService, ip: string): Promise<void> {
  const count = await recordFixedWindowHit(redis, logger, {
    key: authFailureKey(ip),
    windowSeconds: PHONE_HOME_AUTH_FAILURE_WINDOW_SECONDS,
    logTag: LOG_TAG,
  });
  if (count === PHONE_HOME_AUTH_FAILURE_MAX) {
    logger.warn(
      `phone-home.auth_throttled ip=${ip} failures=${PHONE_HOME_AUTH_FAILURE_MAX} window=${PHONE_HOME_AUTH_FAILURE_WINDOW_SECONDS}s`,
    );
  }
}
