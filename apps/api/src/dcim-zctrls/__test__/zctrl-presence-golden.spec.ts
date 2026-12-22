// Decodes the zone controller's golden presence hashes (bridge-presence-v1) with the hub's readers; its writer is
// pinned in apps/zctrl/src/leader-election/__test__/zctrl-presence-golden.spec.ts.
import { parseStandbyHealth } from '@repo/device-domain';
import { zctrlCapabilitiesSchema, ZoneControllerPresenceHashSchema } from '@repo/hub-zctrl-protocol';
import { loadZctrlWireVectors } from 'src/common/redis/__test__/zctrl-wire-vectors';
import { REDIS_KEYS } from 'src/common/redis/redis-keys';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { toPresence } from '../zctrl-presence.overlay';
import { ZctrlPresenceInterfaceSchema } from '../zctrl-presence.schema';
import { parseZctrlCapabilities } from '../zone-capability.reader';

const DecodedSchema = z.object({
  online: z.boolean(),
  isLeader: z.boolean(),
  interfaces: z.array(z.object({ name: z.string(), macAddress: z.string(), address: z.string() })),
  activePlugins: z.array(z.object({ id: z.string(), version: z.string() })),
  capabilities: zctrlCapabilitiesSchema.strict(),
  dhcp: z
    .object({ isLeader: z.boolean(), hydrated: z.boolean(), answering: z.boolean(), pxePortBound: z.boolean() })
    .nullable(),
});

const corpus = loadZctrlWireVectors(
  'bridge-presence-v1',
  '99f1e032227cb09114e4f3f099710b1b06efb560f23a67796377c2903a6b82ab',
  z.object({
    zone_id: z.string(),
    vectors: z.array(
      z.object({
        name: z.string(),
        inputs: z.object({ instance_id: z.string() }),
        wire: z.string(),
        mapping: z.record(z.string()),
        hub_now_ms: z.number().int(),
        hub_decoded: DecodedSchema,
      }),
    ),
  }),
);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('bridge-presence-v1 golden corpus (hub readers)', () => {
  it.each(corpus.vectors.map((v) => [v.name, v] as const))('%s decodes to the golden presence', (_l, v) => {
    vi.spyOn(Date, 'now').mockReturnValue(v.hub_now_ms);
    const { dhcp, capabilities, ...presence } = v.hub_decoded;

    expect(REDIS_KEYS.zctrlInstance(corpus.zone_id, v.inputs.instance_id)).toBe(v.wire);
    expect(ZoneControllerPresenceHashSchema.parse(v.mapping)).toEqual(v.mapping);
    expect(toPresence(v.mapping)).toEqual(presence);
    expect(parseStandbyHealth(v.mapping.dhcp_standby_health)).toEqual(dhcp);
    expect(parseZctrlCapabilities(v.mapping.capabilities_json)).toEqual(capabilities);
  });

  it.each(corpus.vectors.map((v) => [v.name, v] as const))(
    '%s interfaces_json parses for the presence reconciler without losing a field',
    (_l, v) => {
      const raw: unknown = JSON.parse(v.mapping.interfaces_json ?? '');
      expect(z.array(ZctrlPresenceInterfaceSchema).parse(raw)).toEqual(raw);
    },
  );
});
