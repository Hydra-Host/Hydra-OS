import { Injectable, type OnModuleInit } from '@nestjs/common';

import { RedisService } from '../common/redis/redis.service.js';

import { setBmcCache } from './bmc-cache-holder.js';
import { setTelegrafCache } from './telegraf-cache-holder.js';

@Injectable()
export class BmcCacheBinder implements OnModuleInit {
  constructor(private readonly redis: RedisService) {}

  onModuleInit(): void {
    setBmcCache(this.redis);
    setTelegrafCache(this.redis);
  }
}
