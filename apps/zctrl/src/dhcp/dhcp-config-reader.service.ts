import { getTelemetryMeter } from '@repo/telemetry';

import { getErrorMessage } from '../common/error-utils';
import { GatedScan, type ConfigScanGate } from '../common/redis/config-generation-gate';
import { readAtom, type AtomCache } from '../device-record/atom/atom-fetcher';
import { ContextLogger } from '../logger/logger.service';
import { dhcpConfigScanPattern, dhcpZoneConfigKey } from '../wire';
import { openZoneConfigAtom } from '../zone-crypto/zone-config-atom-open';
import { isZoneCryptoRequired } from '../zone-crypto/zone-crypto.config';
import {
  getActiveZoneCryptoSnapshot,
  isZoneCryptoBlocked,
  type ZoneCryptoSnapshot,
} from '../zone-crypto/zone-crypto.service';
import {
  DhcpAtomSealCarrierSchema,
  DhcpAtomSealSchema,
  DhcpAtomValueSchema,
  DhcpZoneOpsAtomValueSchema,
  type DhcpAtomValue,
  type DhcpZoneOpsAtomValue,
} from './dhcp-atom-value.schema.js';

// Regex to extract prefixId from atom keys of the form "prefix:<uuid>:config:dhcp".
const PREFIX_ID_PATTERN = /^prefix:([^:]+):config:dhcp$/;

type DropReason = 'unsealed' | 'malformed' | 'unopenable' | 'invalid';

const droppedRecords = getTelemetryMeter('brokkr-bridge').createCounter('brokkr.dhcp.sealed_records_dropped', {
  description: 'Sealed DHCP config records the zone controller did not use',
});

const DROPPED = Symbol('dropped');

function recordDropped(reason: DropReason): typeof DROPPED {
  droppedRecords.add(1, { reason });
  return DROPPED;
}

interface DhcpConfigScan {
  configs: Map<string, DhcpAtomValue>;
  dropped: number;
}

/** Fail-closed: a Redis error must yield { ok: false } (callers preserve current state), never
 *  an empty map — an empty map tells the engine "no DHCP anywhere" — and must not throw. */
export type DhcpConfigReadResult = { ok: true; configs: Map<string, DhcpAtomValue>; dropped: number } | { ok: false };

export type AtomReaderRedis = AtomCache & {
  scan(pattern: string, jobId?: string): Promise<string[]>;
};

export class DhcpConfigReaderService {
  private readonly prefixConfigs: GatedScan<DhcpConfigScan>;

  /** `zoneId` is this zone controller's own zone, never read from a record; it binds the seals that are opened. */
  constructor(
    private readonly redis: AtomReaderRedis,
    private readonly logger: ContextLogger,
    private readonly zoneId: string,
    gate: ConfigScanGate | null = null,
  ) {
    this.prefixConfigs = new GatedScan(gate, ({ configs, dropped }) => ({ configs: new Map(configs), dropped }));
  }

  async readAll(jobId: string = ''): Promise<DhcpConfigReadResult> {
    if (isZoneCryptoBlocked()) return { ok: false };
    const scan = await this.prefixConfigs.read(jobId, () => this.scanAll(jobId));
    return scan === null ? { ok: false } : { ok: true, ...scan };
  }

  private async scanAll(jobId: string): Promise<DhcpConfigScan | null> {
    let keys: string[];
    try {
      keys = await this.redis.scan(dhcpConfigScanPattern(), jobId);
    } catch (error) {
      void this.logger.warning(`Failed to SCAN DHCP config atoms — returning unavailable: ${getErrorMessage(error)}`, {
        jobId,
      });
      return null;
    }

    const configs = new Map<string, DhcpAtomValue>();
    const snapshot = isZoneCryptoRequired() ? getActiveZoneCryptoSnapshot() : null;

    let entries: Array<{ key: string; value: DhcpAtomValue | null | typeof DROPPED }>;
    try {
      entries = await Promise.all(
        keys.map(async (key) => ({
          key,
          value:
            snapshot === null
              ? await readAtom(this.redis, key, DhcpAtomValueSchema, { jobId })
              : await this.readSealed(snapshot, key, jobId),
        })),
      );
    } catch (error) {
      void this.logger.warning(`Failed to read DHCP config atoms — returning unavailable: ${getErrorMessage(error)}`, {
        jobId,
      });
      return null;
    }

    let dropped = 0;
    for (const { key, value } of entries) {
      if (value === DROPPED) {
        dropped += 1;
        continue;
      }
      if (value === null) continue;

      const prefixId = PREFIX_ID_PATTERN.exec(key)?.[1];
      if (prefixId === undefined) {
        void this.logger.warning(`DHCP config atom key does not match expected pattern: ${key}`, { jobId });
        continue;
      }
      configs.set(prefixId, value);
    }

    return { configs, dropped };
  }

  // Only the opened value is used: the plain fields of a sealed record are never read.
  private async readSealed(
    snapshot: ZoneCryptoSnapshot,
    key: string,
    jobId: string,
  ): Promise<DhcpAtomValue | null | typeof DROPPED> {
    const carrier = await readAtom(this.redis, key, DhcpAtomSealCarrierSchema, { jobId });
    if (carrier === null) return null;
    if (carrier.seal === undefined) {
      void this.logger.warning(`DHCP config record ${key} is not sealed for this zone — not used`, { jobId });
      return recordDropped('unsealed');
    }
    const seal = DhcpAtomSealSchema.safeParse(carrier.seal);
    if (!seal.success) {
      void this.logger.warning(`DHCP config record ${key} carries a malformed seal — not used`, { jobId });
      return recordDropped('malformed');
    }
    try {
      const plaintext = openZoneConfigAtom(snapshot, seal.data, { zoneId: this.zoneId, atomKey: key });
      const parsed = DhcpAtomValueSchema.safeParse(JSON.parse(plaintext.toString('utf8')));
      if (parsed.success) return parsed.data;
      void this.logger.warning(`DHCP config record ${key} holds an invalid configuration — not used`, { jobId });
      return recordDropped('invalid');
    } catch (error) {
      void this.logger.warning(`DHCP config record ${key} could not be opened — not used: ${getErrorMessage(error)}`, {
        jobId,
      });
      return recordDropped('unopenable');
    }
  }

  /** Null on absent atom or read failure — callers keep their current runtime tuning. */
  async readZoneOps(jobId: string = ''): Promise<DhcpZoneOpsAtomValue | null> {
    try {
      return await readAtom(this.redis, dhcpZoneConfigKey(), DhcpZoneOpsAtomValueSchema, { jobId });
    } catch (error) {
      void this.logger.warning(
        `Failed to read DHCP zone ops atom — keeping current runtime tuning: ${getErrorMessage(error)}`,
        { jobId },
      );
      return null;
    }
  }
}
