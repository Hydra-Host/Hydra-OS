// Pins the hub half of the two recorded hub/zone controller wire differences in the zone controller's
// wire-recorded-facts-v1 corpus; the other half is pinned in apps/zctrl/src/__test__/wire-recorded-facts-golden.spec.ts.
import { ownedDomainSchema } from '@repo/api-client';
import type { LoggerService } from 'src/logger/logger.service';
import { DnsConfigAtomSchema } from 'src/zctrl/dns/dns-atom.schema';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ConfigAtomWriter } from '../config-atom-writer.service';
import { ipxeUrl, TTL_IPXE_URL_SECONDS } from '../redis-keys';
import { loadZctrlWireVectors } from './zctrl-wire-vectors';

const corpus = loadZctrlWireVectors(
  'wire-recorded-facts-v1',
  '6d4a283d241fd8acbb8170d7497ea676ae457e475e49eecf8ac83b5ffce287c5',
  z.object({
    zone_id: z.string(),
    ipxe_url: z.object({
      device_id: z.string(),
      wire: z.string(),
      value: z.string(),
      hub_ttl_seconds: z.number().int(),
      bridge_ttl_seconds: z.number().int(),
    }),
    owned_domain: z.object({
      dns_config_base: z.record(z.unknown()),
      vectors: z.array(z.object({ value: z.string(), hub_accepts: z.boolean(), bridge_accepts: z.boolean() })),
    }),
  }),
);

describe('wire-recorded-facts-v1 golden corpus (hub)', () => {
  it('writes ipxe_url as a plain string for 3600 seconds, not the zone controller 21600', async () => {
    const fact = corpus.ipxe_url;
    const set = vi.fn(async () => 'OK');
    const logger: Pick<LoggerService, 'log'> = { log: vi.fn() };
    // @ts-expect-error setString only touches set on Redis and log on the logger
    const writer = new ConfigAtomWriter({ set }, logger, { isSuspended: async () => false });

    await writer.setString(corpus.zone_id, ipxeUrl(fact.device_id), fact.value, TTL_IPXE_URL_SECONDS);

    expect(TTL_IPXE_URL_SECONDS).toBe(fact.hub_ttl_seconds);
    expect(set.mock.calls).toEqual([[fact.wire, fact.value, 'EX', fact.hub_ttl_seconds]]);
    expect(fact.hub_ttl_seconds).not.toBe(fact.bridge_ttl_seconds);
  });

  it.each(corpus.owned_domain.vectors.map((v) => [v.value, v] as const))(
    'ownedDomain %s is accepted by the hub API and config:dns write schemas exactly when the corpus says',
    (_l, v) => {
      const atom = { ...corpus.owned_domain.dns_config_base, ownedDomain: v.value };
      expect(ownedDomainSchema.safeParse(v.value).success).toBe(v.hub_accepts);
      expect(DnsConfigAtomSchema.safeParse(atom).success).toBe(v.hub_accepts);
    },
  );

  it('keeps the trailing dot through the config:dns write schema', () => {
    const atom = { ...corpus.owned_domain.dns_config_base, ownedDomain: 'lan.' };
    expect(DnsConfigAtomSchema.parse(atom).ownedDomain).toBe('lan.');
  });
});
