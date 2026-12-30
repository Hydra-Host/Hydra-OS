import { z } from 'zod';

import { deviceHealth } from '../../wire';

import type { SensorDemotionPort } from './telegraf-config-writer.types';

// RedisService / the telegraf cache both satisfy this (get on the zone-prefixed keyspace).
export interface HealthRecordReader {
  get(key: string, jobId?: string): Promise<string | null>;
}

const HealthDemotionFields = z.object({
  bmc_creds_valid: z.boolean().nullable().optional(),
  bmc_ipmi_reachable: z.boolean().nullable().optional(),
  bmc_redfish_reachable: z.boolean().nullable().optional(),
});

function parseHealth(raw: string): z.infer<typeof HealthDemotionFields> | null {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = HealthDemotionFields.safeParse(json);
  return parsed.success ? parsed.data : null;
}

// Reuses device-health's record (no dedicated atom): demote to ICMP-only when the BMC is reachable but
// its creds don't work — bmc_creds_valid===false, or reachable-but-unverifiable (creds_valid null).
export class HealthRecordSensorDemotion implements SensorDemotionPort {
  constructor(
    private readonly redis: HealthRecordReader,
    private readonly jobId: string = '',
  ) {}

  async isDemoted(deviceId: string): Promise<boolean> {
    let raw: string | null;
    try {
      raw = await this.redis.get(deviceHealth(deviceId), this.jobId);
    } catch {
      return false;
    }
    if (raw === null) return false;
    const health = parseHealth(raw);
    if (health === null) return false;
    if (health.bmc_creds_valid === true) return false;
    if (health.bmc_creds_valid === false) return true;
    // creds_valid null/undefined: demote only if the BMC answers at all (up, but can't authenticate).
    return health.bmc_ipmi_reachable === true || health.bmc_redfish_reachable === true;
  }
}
