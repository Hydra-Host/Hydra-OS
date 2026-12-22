import { Inject, Injectable } from '@nestjs/common';
import {
  intersectZctrlCapabilities,
  zctrlCapabilitiesSchema,
  ZoneControllerPresenceHashSchema,
  type ZctrlCapabilities,
} from '@repo/hub-zctrl-protocol';
import Redis from 'ioredis';
import { REDIS_CLIENT, scanKeys } from 'src/common/redis';
import { REDIS_KEYS } from 'src/common/redis/redis-keys';
import { presenceIsLive } from './zctrl-presence.overlay';

/** The capabilities one presence hash advertises; null when the field is absent or the schema refuses it. */
export function parseZctrlCapabilities(raw: string | undefined): ZctrlCapabilities | null {
  if (!raw) return null;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = zctrlCapabilitiesSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

@Injectable()
export class ZoneCapabilityReader {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  /** What every live zone controller of the zone can do; null when they share nothing usable; throws when Redis cannot be read. */
  async read(zoneId: string): Promise<ZctrlCapabilities | null> {
    const keys = await scanKeys(this.redis, REDIS_KEYS.zctrlInstance(zoneId));
    const live: ZctrlCapabilities[] = [];
    for (const key of keys.sort()) {
      const hash = await this.redis.hgetall(key);
      if (!presenceIsLive(hash)) continue;
      const presence = ZoneControllerPresenceHashSchema.safeParse(hash);
      const capabilities = presence.success ? parseZctrlCapabilities(presence.data.capabilities_json) : null;
      // a job can land on any live zone controller, so one that advertises nothing hides the rest
      if (!capabilities) return null;
      live.push(capabilities);
    }
    return intersectZctrlCapabilities(live);
  }
}
