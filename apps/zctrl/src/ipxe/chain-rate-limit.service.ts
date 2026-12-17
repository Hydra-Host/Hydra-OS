import { Injectable, Optional } from '@nestjs/common';

import { getErrorMessage } from '../common/error-utils';
import { RedisService } from '../common/redis/redis.service';
import { logWarning } from '../logger/logger.service';

const KEY_PREFIX = 'rl:chain';
const UNKNOWN_KEY_PREFIX = 'rl:chain:unknown';
const DEFAULT_RATE_LIMIT = 10;
const DEFAULT_RATE_WINDOW_S = 60;
const DEFAULT_UNKNOWN_RATE_LIMIT = 20;
const DEFAULT_UNKNOWN_RATE_WINDOW_S = 3600;

export interface ChainRateLimitConfig {
  limit: number;
  windowS: number;
  unknownLimit?: number;
  unknownWindowS?: number;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function buildChainRateLimitConfig(env: NodeJS.ProcessEnv = process.env): ChainRateLimitConfig {
  return {
    limit: parsePositiveInt(env.IPXE_CHAIN_RATE_LIMIT, DEFAULT_RATE_LIMIT),
    windowS: parsePositiveInt(env.IPXE_CHAIN_RATE_WINDOW_S, DEFAULT_RATE_WINDOW_S),
    unknownLimit: parsePositiveInt(env.IPXE_CHAIN_UNKNOWN_RATE_LIMIT, DEFAULT_UNKNOWN_RATE_LIMIT),
    unknownWindowS: parsePositiveInt(env.IPXE_CHAIN_UNKNOWN_RATE_WINDOW_S, DEFAULT_UNKNOWN_RATE_WINDOW_S),
  };
}

@Injectable()
export class ChainRateLimitService {
  private readonly limit: number;
  private readonly windowS: number;
  private readonly unknownLimit: number;
  private readonly unknownWindowS: number;
  private outageLogged = false;

  constructor(
    private readonly redis: RedisService,
    @Optional() config: ChainRateLimitConfig = buildChainRateLimitConfig(),
  ) {
    this.limit = config.limit;
    this.windowS = config.windowS;
    this.unknownLimit = config.unknownLimit ?? DEFAULT_UNKNOWN_RATE_LIMIT;
    this.unknownWindowS = config.unknownWindowS ?? DEFAULT_UNKNOWN_RATE_WINDOW_S;
  }

  // Fixed-window counter keyed on client IP. Fail-open: boot PXE must survive a Redis blip.
  async check(clientIp: string, jobId?: string): Promise<boolean> {
    return this.checkWindow(`${KEY_PREFIX}:${clientIp}`, this.limit, this.windowS, jobId);
  }

  // Sustained per-IP budget for unknown/placeholder writes (30d discovery:pending + 24h hub placeholder).
  async checkUnknownWrite(clientIp: string, jobId?: string): Promise<boolean> {
    return this.checkWindow(`${UNKNOWN_KEY_PREFIX}:${clientIp}`, this.unknownLimit, this.unknownWindowS, jobId);
  }

  private async checkWindow(key: string, limit: number, windowS: number, jobId?: string): Promise<boolean> {
    try {
      const count = await this.redis.incrWindow(key, windowS, jobId);
      this.outageLogged = false;
      return count <= limit;
    } catch (error) {
      if (!this.outageLogged) {
        this.outageLogged = true;
        await logWarning(`chain rate limiter unavailable, failing open: ${getErrorMessage(error)}`, { jobId });
      }
      return true;
    }
  }
}
