import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DeviceContext } from '../../../device-context/device-context.types';
import { resolvePrefix } from '../netplan';

// The facts writer's database spec seeds these same cases, so the render and the write cannot drift apart.
const FIXTURE = join(__dirname, '../../../../../test/fixtures/renderer-picks.json');

interface FixtureGateway {
  hop: string;
  priority: number | null;
  vrf: string | null;
}
interface FixturePrefix {
  key: string;
  cidr: string;
  vrf: string | null;
  gateways: FixtureGateway[];
}
interface FixtureCase {
  name: string;
  prefixes: FixturePrefix[];
  address: { cidr: string; vrf: string | null };
  expected: { prefixes: string[]; hops: string[] };
}
const { cases } = JSON.parse(readFileSync(FIXTURE, 'utf8')) as { cases: FixtureCase[] };

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, index) =>
    permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]),
  );
}

// The query orders a prefix's gateways by priority, no priority first; rows of equal priority come back in any order.
const byPriority = (a: FixtureGateway, b: FixtureGateway) =>
  (a.priority ?? -Infinity) === (b.priority ?? -Infinity) ? 0 : (a.priority ?? -Infinity) < (b.priority ?? -Infinity) ? -1 : 1;

function contextOf(rows: Array<{ prefix: FixturePrefix; gateways: FixtureGateway[] }>): DeviceContext {
  return {
    ipam: {
      vrfPrefixes: [],
      prefixes: rows.map(({ prefix, gateways }) => ({
        id: prefix.key,
        prefix: prefix.cidr,
        vrfId: prefix.vrf,
        gateways: gateways.map((g) => ({ vrfId: g.vrf, routingPriority: g.priority, gatewayIp: { address: g.hop } })),
      })),
    },
  } as unknown as DeviceContext;
}

// Every pick the renderer may make: it breaks a tie on mask or priority by the order rows come back in.
function possiblePicks(fixture: FixtureCase) {
  const prefixes = new Set<string>();
  const hops = new Set<string>();
  // One gateway order per prefix, all combinations.
  const gatewayOrders = fixture.prefixes.reduce<FixtureGateway[][][]>(
    (acc, prefix) =>
      acc.flatMap((chosen) => permutations(prefix.gateways).map((order) => [...chosen, order.sort(byPriority)])),
    [[]],
  );
  for (const prefixOrder of permutations(fixture.prefixes.map((_, index) => index))) {
    for (const orders of gatewayOrders) {
      const rows = prefixOrder.map((index) => ({ prefix: fixture.prefixes[index]!, gateways: orders[index]! }));
      const picked = resolvePrefix(contextOf(rows), fixture.address.cidr, fixture.address.vrf);
      if (picked === null) continue;
      prefixes.add(picked.prefix.id);
      if (picked.gateway !== null) hops.add(picked.gateway.gatewayIp.address);
    }
  }
  return { prefixes: [...prefixes].sort(), hops: [...hops].sort() };
}

describe('the renderer prefix and gateway pick against the shared fixture', () => {
  it('covers every kind of choice', () => {
    expect(cases.length).toBeGreaterThanOrEqual(10);
    expect(cases.some((c) => c.expected.prefixes.length > 1)).toBe(true);
    expect(cases.some((c) => c.expected.hops.length > 1)).toBe(true);
  });

  it.each(cases)('$name', (fixture) => {
    expect(possiblePicks(fixture)).toEqual(fixture.expected);
  });
});
