import { z } from 'zod';

const protocolRangeSchema = z.object({ min: z.number().int().positive(), max: z.number().int().positive() });

// the one rule for "no common version": the schema and the intersection both ask it
function hasProtocolVersion(range: z.infer<typeof protocolRangeSchema>): boolean {
  return range.min <= range.max;
}

// not strict: a hub strips a field that a newer zone controller adds instead of failing its parse
export const zctrlCapabilitiesSchema = z.object({
  hub_zctrl_protocol: protocolRangeSchema.refine(hasProtocolVersion, { message: 'min must not be above max' }),
  sagas: z.array(z.string()),
  plan_format: z.number().int().positive(),
});

export type ZctrlCapabilities = z.infer<typeof zctrlCapabilitiesSchema>;

export const HUB_ZCTRL_PROTOCOL: ZctrlCapabilities['hub_zctrl_protocol'] = { min: 1, max: 1 };

// one rule per field: a new capability field does not compile until it has a rule here
function mergeCapabilities(first: ZctrlCapabilities, second: ZctrlCapabilities): ZctrlCapabilities {
  return {
    hub_zctrl_protocol: {
      min: Math.max(first.hub_zctrl_protocol.min, second.hub_zctrl_protocol.min),
      max: Math.min(first.hub_zctrl_protocol.max, second.hub_zctrl_protocol.max),
    },
    sagas: first.sagas.filter((saga) => second.sagas.includes(saga)),
    plan_format: Math.min(first.plan_format, second.plan_format),
  };
}

/** What every one of the given zone controllers can do; null for an empty list or no common protocol version. */
export function intersectZctrlCapabilities(all: readonly ZctrlCapabilities[]): ZctrlCapabilities | null {
  const [first, ...rest] = all;
  if (!first) return null;
  const merged = rest.reduce(mergeCapabilities, first);
  return hasProtocolVersion(merged.hub_zctrl_protocol) ? merged : null;
}
