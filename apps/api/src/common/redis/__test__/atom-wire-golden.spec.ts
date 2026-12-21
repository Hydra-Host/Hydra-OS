// Pins the exact bytes ConfigAtomWriter writes for the atom envelope and every zone-controller-read atom value to the
// zone controller's atom-envelope-bytes-v1 and atom-values-v1 golden corpora; its twin is atom-wire-golden.spec.ts there.
import { DeviceSecretAtomSchema } from 'src/device-secret/device-secret-atom.schema';
import type { LoggerService } from 'src/logger/logger.service';
import { DeviceRecordSchema } from 'src/zctrl/device-record/device-record.schema';
import { DhcpAtomSchema, DhcpZoneOpsAtomSchema } from 'src/zctrl/dhcp/dhcp-atom.schema';
import { DnsConfigAtomSchema, DnsPrefixOverrideAtomSchema } from 'src/zctrl/dns/dns-atom.schema';
import { DnsRecordsAtomSchema } from 'src/zctrl/dns/dns-records-atom.schema';
import { NetplanAtomSchema } from 'src/zctrl/netplan/netplan-atom.schema';
import { DeployTokenSchema } from 'src/zctrl/server-token/server-token.service';
import { VrrpAtomSchema } from 'src/zctrl/vrrp/vrrp-atom.schema';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ConfigAtomWriter } from '../config-atom-writer.service';
import { loadZctrlWireVectors } from './zctrl-wire-vectors';

const EnvelopeVectorSchema = z.object({
  name: z.string(),
  writer: z.enum(['writeAtomJson', 'writeAtomString', 'writeAtomError']),
  key: z.string(),
  schema: z.string().optional(),
  value: z.unknown().optional(),
  reason: z.string().optional(),
  ttl_seconds: z.number().int(),
  request_id: z.string().nullable(),
  wire: z.string(),
  bytes: z.string(),
});

const AtomVectorSchema = z.object({
  name: z.string(),
  key: z.string(),
  schema: z.string(),
  ttl_seconds: z.number().int(),
  request_id: z.string().nullable(),
  value: z.unknown(),
  plaintext: z.unknown().optional(),
  wire: z.string(),
  bytes: z.string(),
});

const envelopes = loadZctrlWireVectors(
  'atom-envelope-bytes-v1',
  '02020d03efb450f98fef8eb6345736335bb59b3f702da915ce000f72cbf8722a',
  z.object({ zone_id: z.string(), written_at: z.number().int(), vectors: z.array(EnvelopeVectorSchema) }),
);

const atoms = loadZctrlWireVectors(
  'atom-values-v1',
  '0b0fa180d275fcf5beda0199bb46785b4c94de00c699465a013f07f5fad3336f',
  z.object({ zone_id: z.string(), written_at: z.number().int(), atoms: z.array(AtomVectorSchema) }),
);

const HUB_VALUE_SCHEMAS: Readonly<Record<string, z.ZodType<unknown>>> = {
  device_record: DeviceRecordSchema,
  device_secret: DeviceSecretAtomSchema,
  netplan: NetplanAtomSchema,
  dhcp: DhcpAtomSchema,
  dhcp_zone_ops: DhcpZoneOpsAtomSchema,
  dns_config: DnsConfigAtomSchema,
  dns_prefix_override: DnsPrefixOverrideAtomSchema,
  dns_records: DnsRecordsAtomSchema,
  vrrp: VrrpAtomSchema,
};

function hubSchema(name: string | undefined): z.ZodType<unknown> {
  const schema = name === undefined ? undefined : HUB_VALUE_SCHEMAS[name];
  if (!schema) throw new Error(`no hub write schema named ${name}`);
  return schema;
}

describe('atom wire golden corpora (hub writer)', () => {
  const evalCalls: unknown[][] = [];
  let writer: ConfigAtomWriter;

  beforeEach(() => {
    evalCalls.length = 0;
    const redis = {
      eval: vi.fn(async (...args: unknown[]) => {
        evalCalls.push(args);
        return 'OK';
      }),
    };
    const logger: Pick<LoggerService, 'log' | 'debug' | 'warn' | 'error'> = {
      log: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    // @ts-expect-error the writer only touches eval on Redis and log/debug on the logger in these paths
    writer = new ConfigAtomWriter(redis, logger, { isSuspended: async () => false });
    vi.spyOn(Date, 'now').mockReturnValue(envelopes.written_at);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function lastWrite(): { wire: unknown; bytes: unknown; writtenAt: unknown; ttl: unknown } {
    const call = evalCalls.at(-1) ?? [];
    const [bytes, writtenAt, ttl] = call.slice(-3);
    return { wire: call[2], bytes, writtenAt, ttl };
  }

  it.each(envelopes.vectors.map((v) => [v.name, v] as const))('%s writes the golden envelope bytes', async (_l, v) => {
    const opts = { request_id: v.request_id };
    if (v.writer === 'writeAtomJson') {
      await writer.writeAtomJson(envelopes.zone_id, v.key, v.value, hubSchema(v.schema), v.ttl_seconds, opts);
    } else if (v.writer === 'writeAtomString') {
      await writer.writeAtomString(envelopes.zone_id, v.key, z.string().parse(v.value), v.ttl_seconds, opts);
    } else {
      await writer.writeAtomError(envelopes.zone_id, v.key, v.reason ?? '', v.ttl_seconds, opts);
    }
    expect(lastWrite()).toEqual({
      wire: v.wire,
      bytes: v.bytes,
      writtenAt: String(envelopes.written_at),
      ttl: String(v.ttl_seconds),
    });
  });

  it.each(atoms.atoms.map((v) => [v.name, v] as const))('%s writes the golden atom bytes', async (_l, v) => {
    await writer.writeAtomJson(atoms.zone_id, v.key, v.value, hubSchema(v.schema), v.ttl_seconds, {
      request_id: v.request_id,
    });
    expect(lastWrite()).toEqual({
      wire: v.wire,
      bytes: v.bytes,
      writtenAt: String(atoms.written_at),
      ttl: String(v.ttl_seconds),
    });
  });

  it('seals the deploy_token plaintext the hub schema produces unchanged', () => {
    const deploy = atoms.atoms.find((v) => v.name === 'deploy_token');
    expect(DeployTokenSchema.parse(deploy?.plaintext)).toEqual(deploy?.plaintext);
  });
});
