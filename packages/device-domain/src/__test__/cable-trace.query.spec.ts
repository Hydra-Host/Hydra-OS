import { type CableLengthUnit, type CableSide, type CableTerminationType, Prisma } from '@repo/database';
import { describe, expect, it, vi } from 'vitest';
import { traceCable } from '../cable-trace.query';

interface Port {
  type: CableTerminationType;
  id: string;
  name: string;
  device: string;
  supplierId?: string;
  deviceDeleted?: boolean;
}

interface Cable {
  id: string;
  a?: Port;
  b?: Port;
  length?: number;
  lengthUnit?: CableLengthUnit;
  deleted?: boolean;
}

interface Panel {
  rear: Port & { positions: number };
  fronts: Array<Port & { position: number }>;
}

interface CircuitSide {
  id: string;
  termSide: 'A' | 'Z';
  circuitId: string;
  cid: string;
  organizationId: string | null;
  providerNetworkId: string | null;
  deletedAt?: Date | null;
}

function fixtureClient(cables: Cable[], panels: Panel[] = [], ports: Port[] = [], circuitSides: CircuitSide[] = []) {
  const allPorts = [
    ...ports,
    ...cables.flatMap((cable) => [cable.a, cable.b]),
    ...panels.flatMap((panel) => [panel.rear, ...panel.fronts]),
  ].filter((port) => port !== undefined);
  const ends = (cable: Cable) =>
    (['A', 'B'] as const).flatMap((side: CableSide) => {
      const port = side === 'A' ? cable.a : cable.b;
      return port ? [{ cableSide: side, terminationType: port.type, terminationId: port.id }] : [];
    });
  const client = {
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      // Honors the live predicate of the circuit side read, so a soft deleted side reads as gone.
      if (sql.includes('"CircuitTermination"')) {
        const liveOnly = sql.includes('ct."deletedAt" IS NULL');
        return circuitSides.filter((side) => values.includes(side.id) && !(liveOnly && side.deletedAt));
      }
      const port = allPorts.find((candidate) => values.includes(candidate.id) && !candidate.deviceDeleted);
      return port
        ? [
            {
              id: port.id,
              name: port.name,
              deviceId: port.device,
              deviceName: port.device,
              deviceRole: 'Server',
              supplierId: port.supplierId ?? 'org-1',
            },
          ]
        : [];
    }),
    cableTermination: {
      findMany: vi.fn(
        async ({
          where,
          take,
        }: {
          where: { terminationType: string; terminationId: string; cable?: { deletedAt: null } };
          take: number;
        }) =>
          cables
            .filter((cable) => !(where.cable?.deletedAt === null && cable.deleted))
            .flatMap((cable) => {
              const end = ends(cable).find(
                (t) => t.terminationType === where.terminationType && t.terminationId === where.terminationId,
              );
              if (!end) return [];
              return [
                {
                  cableSide: end.cableSide,
                  cable: {
                    id: cable.id,
                    label: null,
                    status: 'CONNECTED',
                    type: 'CAT6',
                    length: cable.length === undefined ? null : new Prisma.Decimal(cable.length),
                    lengthUnit: cable.lengthUnit ?? null,
                    terminations: ends(cable),
                  },
                },
              ];
            })
            .slice(0, take),
      ),
    },
    frontPort: {
      findUnique: vi.fn(async ({ where }) => {
        for (const { rear, fronts } of panels) {
          const front = where.rearPortId_rearPortPosition
            ? rear.id === where.rearPortId_rearPortPosition.rearPortId &&
              fronts.find((f) => f.position === where.rearPortId_rearPortPosition.rearPortPosition)
            : fronts.find((f) => f.id === where.id);
          if (front) return { id: front.id, name: front.name, rearPortPosition: front.position, rearPort: rear };
        }
        return null;
      }),
      findMany: vi.fn(async ({ where }) =>
        (panels.find((p) => p.rear.id === where.rearPortId)?.fronts ?? []).map((f) => ({
          id: f.id,
          name: f.name,
          rearPortPosition: f.position,
        })),
      ),
    },
    rearPort: {
      findUnique: vi.fn(async ({ where }) => panels.find((p) => p.rear.id === where.id)?.rear ?? null),
    },
    circuitTermination: {
      findFirst: vi.fn(
        async ({ where }) =>
          circuitSides.find(
            (side) =>
              side.circuitId === where.circuitId &&
              side.termSide === where.termSide &&
              where.deletedAt === null &&
              !side.deletedAt,
          ) ?? null,
      ),
    },
  };
  return { client: client as never, mocks: client };
}

const port = (type: CableTerminationType, id: string, device: string, supplierId?: string): Port => ({
  type,
  id,
  name: id,
  device,
  supplierId,
});

const eth0 = port('INTERFACE', 'eth0', 'gpu-01');
const swp1 = port('INTERFACE', 'swp1', 'leaf-1');
const swp7 = port('INTERFACE', 'swp7', 'leaf-1');
const eth7 = port('INTERFACE', 'eth7', 'gpu-07');

function patchPanel(name: string, positions: number, frontPositions: number[]): Panel {
  return {
    rear: { ...port('REAR_PORT', `${name}-rear`, name), positions },
    fronts: frontPositions.map((position) => ({ ...port('FRONT_PORT', `${name}-front${position}`, name), position })),
  };
}

const circuitSide = (termSide: 'A' | 'Z', providerNetworkId: string | null = null): CircuitSide => ({
  id: `ct-${termSide}`,
  termSide,
  circuitId: 'circuit-1',
  cid: 'CID-100',
  organizationId: 'org-1',
  providerNetworkId,
});
const sidePort = (side: CircuitSide): Port => ({ type: 'CIRCUIT_TERMINATION', id: side.id, name: side.id, device: '' });

const ppA = patchPanel('pp-a', 24, [7]);
const ppB = patchPanel('pp-b', 24, [7]);
const front7 = ppA.fronts[0];

describe('traceCable', () => {
  it('traces a direct cable to the far interface in one complete segment', async () => {
    const { client } = fixtureClient([{ id: 'c1', a: eth0, b: swp1, length: 3, lengthUnit: 'METERS' }]);
    const trace = await traceCable(client, 'org-1', eth0);
    expect(trace).toMatchObject({
      origin: { device: { name: 'gpu-01' }, port: { id: 'eth0', type: 'INTERFACE' } },
      complete: true,
      stopReason: 'endpoint',
      hops: [],
      totalLengthM: 3,
      lengthDefinitive: true,
      relatedPaths: [],
    });
    expect(trace?.segments).toHaveLength(1);
    expect(trace?.segments[0]).toMatchObject({
      near: { port: { id: 'eth0' } },
      cable: { id: 'c1', length: 3, lengthUnit: 'METERS' },
      far: { device: { name: 'leaf-1' }, port: { id: 'swp1' } },
    });
  });

  it('marks a one-ended cable incomplete with no far end', async () => {
    const trace = await traceCable(fixtureClient([{ id: 'c1', a: eth0 }]).client, 'org-1', eth0);
    expect(trace).toMatchObject({
      complete: false,
      stopReason: 'farEndMissing',
      segments: [{ cable: { id: 'c1' }, far: null }],
    });
  });

  it('returns an empty incomplete path for a port without a cable', async () => {
    const trace = await traceCable(fixtureClient([], [], [eth0]).client, 'org-1', eth0);
    expect(trace).toMatchObject({
      complete: false,
      stopReason: 'notCabled',
      segments: [],
      hops: [],
      totalLengthM: null,
    });
  });

  it('passes through a 24-port patch panel from front port 7 to its rear port', async () => {
    const { client } = fixtureClient(
      [
        { id: 'c1', a: eth0, b: front7, length: 2, lengthUnit: 'METERS' },
        { id: 'c2', a: ppA.rear, b: swp7, length: 10, lengthUnit: 'FEET' },
      ],
      [ppA],
    );
    const trace = await traceCable(client, 'org-1', eth0);
    expect(trace).toMatchObject({
      complete: true,
      hops: [{ frontPort: { id: 'pp-a-front7' }, rearPort: { id: 'pp-a-rear' }, position: 7 }],
      lengthDefinitive: true,
    });
    expect(trace?.segments.map((s) => [s.near.port.id, s.cable.id, s.far?.port.id])).toEqual([
      ['eth0', 'c1', 'pp-a-front7'],
      ['pp-a-rear', 'c2', 'swp7'],
    ]);
    expect(trace?.totalLengthM).toBeCloseTo(5.048);
  });

  it('keeps the position across a rear-to-rear trunk and exits the matching front port', async () => {
    const { client } = fixtureClient(
      [
        { id: 'c1', a: eth0, b: front7 },
        { id: 'c2', a: ppA.rear, b: ppB.rear },
        { id: 'c3', a: ppB.fronts[0], b: eth7 },
      ],
      [ppA, ppB],
    );
    const trace = await traceCable(client, 'org-1', eth0);
    expect(trace?.complete).toBe(true);
    expect(trace?.hops).toMatchObject([{ frontPort: { id: 'pp-a-front7' } }, { frontPort: { id: 'pp-b-front7' } }]);
    expect(trace?.segments.at(-1)?.far?.port.id).toBe('eth7');
  });

  it('stops incomplete at a multi-position rear port reached without a position', async () => {
    const { client } = fixtureClient([{ id: 'c2', a: ppA.rear, b: ppB.rear }], [ppA, ppB]);
    const trace = await traceCable(client, 'org-1', ppA.rear);
    expect(trace).toMatchObject({ complete: false, stopReason: 'split', hops: [] });
    expect(trace?.segments).toHaveLength(1);
  });

  it('stops at a rear port position that no front port maps to', async () => {
    const unmapped = patchPanel('pp-u', 24, [8]);
    const { client } = fixtureClient(
      [
        { id: 'c1', a: eth0, b: front7 },
        { id: 'c2', a: ppA.rear, b: unmapped.rear },
      ],
      [ppA, unmapped],
    );
    const trace = await traceCable(client, 'org-1', eth0);
    expect(trace).toMatchObject({ complete: false, stopReason: 'noFrontPort', hops: [{ position: 7 }] });
    expect(trace?.segments).toHaveLength(2);
  });

  it('crosses a single-position rear port without a position on the stack', async () => {
    const single = patchPanel('pp-s', 1, [1]);
    const { client } = fixtureClient(
      [
        { id: 'c1', a: eth0, b: single.rear },
        { id: 'c2', a: single.fronts[0], b: swp1 },
      ],
      [single],
    );
    const trace = await traceCable(client, 'org-1', eth0);
    expect(trace).toMatchObject({ complete: true, hops: [{ position: 1 }] });
  });

  it('stops at a far end on another supplier and hides a foreign start port', async () => {
    const foreign = port('INTERFACE', 'swp9', 'leaf-x', 'org-2');
    const { client } = fixtureClient([{ id: 'c1', a: eth0, b: foreign }]);
    expect(await traceCable(client, 'org-1', eth0)).toMatchObject({
      complete: false,
      stopReason: 'farEndMissing',
      segments: [{ far: null }],
    });
    expect(await traceCable(client, 'org-1', foreign)).toBeNull();
    expect((await traceCable(client, null, eth0))?.complete).toBe(true);
  });

  it('stops when the path loops back onto a cable it already crossed', async () => {
    const loop = patchPanel('pp-l', 1, [1]);
    const { client } = fixtureClient([{ id: 'c1', a: loop.fronts[0], b: loop.rear }], [loop]);
    const trace = await traceCable(client, 'org-1', loop.fronts[0]);
    expect(trace).toMatchObject({ complete: false, stopReason: 'loop', hops: [{ position: 1 }] });
    expect(trace?.segments).toHaveLength(1);
  });

  it('stops at the segment cap without a hop past the last segment', async () => {
    const panels = Array.from({ length: 40 }, (_, index) => patchPanel(`pp-${index}`, 1, [1]));
    const cables = panels.map((panel, index) => ({
      id: `c${index}`,
      a: index === 0 ? eth0 : panels[index - 1].fronts[0],
      b: panel.rear,
    }));
    const { client } = fixtureClient(cables, panels);
    const trace = await traceCable(client, 'org-1', eth0);
    expect(trace).toMatchObject({ complete: false, stopReason: 'maxSegments' });
    expect(trace?.segments).toHaveLength(32);
    expect(trace?.hops).toHaveLength(31);
  });

  it('flags the total length as not definitive when a cable has no length', async () => {
    const { client } = fixtureClient(
      [
        { id: 'c1', a: eth0, b: front7, length: 2, lengthUnit: 'METERS' },
        { id: 'c2', a: ppA.rear, b: swp7 },
      ],
      [ppA],
    );
    expect(await traceCable(client, 'org-1', eth0)).toMatchObject({ totalLengthM: 2, lengthDefinitive: false });
  });

  it('lists the path through a patch-panel port as a related path', async () => {
    const { client } = fixtureClient(
      [
        { id: 'c1', a: eth0, b: front7 },
        { id: 'c2', a: ppA.rear, b: swp7 },
      ],
      [ppA],
    );
    const related = [{ origin: { port: { id: 'eth0' } }, destination: { port: { id: 'swp7' } }, segmentCount: 2 }];
    expect((await traceCable(client, 'org-1', front7))?.relatedPaths).toMatchObject(related);
    const fromRear = await traceCable(client, 'org-1', ppA.rear);
    expect(fromRear?.relatedPaths).toMatchObject(related);
    expect(fromRear?.segments.map((s) => s.far?.port.id)).toEqual(['swp7']);
  });

  it('reads a shared trunk cable once across every related path of a rear port', async () => {
    const panelA = patchPanel('pp-a', 24, [7, 8]);
    const panelB = patchPanel('pp-b', 24, [7, 8]);
    const eth8 = port('INTERFACE', 'eth8', 'gpu-08');
    const { client, mocks } = fixtureClient(
      [
        { id: 'c1', a: eth0, b: panelA.fronts[0] },
        { id: 'c2', a: eth8, b: panelA.fronts[1] },
        { id: 'trunk', a: panelA.rear, b: panelB.rear },
        { id: 'c3', a: panelB.fronts[0], b: swp7 },
        { id: 'c4', a: panelB.fronts[1], b: swp1 },
      ],
      [panelA, panelB],
    );
    const trace = await traceCable(client, 'org-1', panelA.rear);
    expect(trace?.relatedPaths.map((p) => [p.origin?.port.id, p.destination?.port.id, p.segmentCount])).toEqual([
      ['eth0', 'swp7', 3],
      ['eth8', 'swp1', 3],
    ]);
    const rearReads = mocks.cableTermination.findMany.mock.calls.filter(
      ([{ where }]) => where.terminationId === 'pp-a-rear',
    );
    expect(rearReads).toHaveLength(1);
  });

  it('crosses a circuit from the side it enters to its peer side and continues on the far cable', async () => {
    const [sideA, sideZ] = [circuitSide('A'), circuitSide('Z')];
    const { client } = fixtureClient(
      [
        { id: 'c1', a: eth0, b: sidePort(sideA) },
        { id: 'c2', a: sidePort(sideZ), b: swp1 },
      ],
      [],
      [],
      [sideA, sideZ],
    );

    const trace = await traceCable(client, 'org-1', eth0);

    expect(trace?.complete).toBe(true);
    expect(trace?.hops).toEqual([{ circuit: { id: 'circuit-1', cid: 'CID-100' }, fromSide: 'A', toSide: 'Z' }]);
    expect(trace?.segments[0].far).toMatchObject({ device: null, circuit: { cid: 'CID-100', termSide: 'A' } });
    expect(trace?.segments.at(-1)?.far?.port.id).toBe('swp1');
  });

  it('completes on the circuit when its peer side ends on a provider network', async () => {
    const [sideA, sideZ] = [circuitSide('A'), circuitSide('Z', 'provider-network-1')];
    const { client } = fixtureClient([{ id: 'c1', a: eth0, b: sidePort(sideA) }], [], [], [sideA, sideZ]);

    const trace = await traceCable(client, 'org-1', eth0);

    expect(trace).toMatchObject({ complete: true, stopReason: 'providerNetwork', hops: [] });
    expect(trace?.segments).toHaveLength(1);
  });

  it('stops incomplete at a circuit without a peer side', async () => {
    const sideA = circuitSide('A');
    const { client } = fixtureClient([{ id: 'c1', a: eth0, b: sidePort(sideA) }], [], [], [sideA]);

    const trace = await traceCable(client, 'org-1', eth0);

    expect(trace).toMatchObject({ complete: false, stopReason: 'noCircuitPeer' });
  });

  it('treats a soft deleted peer side as no peer and looks sides up with deletedAt null', async () => {
    const [sideA, sideZ] = [circuitSide('A'), { ...circuitSide('Z'), deletedAt: new Date() }];
    const { client, mocks } = fixtureClient([{ id: 'c1', a: eth0, b: sidePort(sideA) }], [], [], [sideA, sideZ]);

    const trace = await traceCable(client, 'org-1', eth0);

    expect(trace).toMatchObject({ complete: false, stopReason: 'noCircuitPeer' });
    expect(mocks.circuitTermination.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { circuitId: sideA.circuitId, termSide: 'Z', deletedAt: null } }),
    );
  });

  it('stops at farEndMissing when the far end is a soft deleted circuit side', async () => {
    const sideA = { ...circuitSide('A'), deletedAt: new Date() };
    const { client } = fixtureClient([{ id: 'c1', a: eth0, b: sidePort(sideA) }], [], [], [sideA]);

    const trace = await traceCable(client, 'org-1', eth0);

    expect(trace).toMatchObject({ complete: false, stopReason: 'farEndMissing', segments: [{ far: null }] });
  });

  it('traces nothing from a soft deleted circuit side', async () => {
    const sideA = { ...circuitSide('A'), deletedAt: new Date() };
    const { client } = fixtureClient([{ id: 'c1', a: sidePort(sideA), b: eth0 }], [], [], [sideA]);

    expect(await traceCable(client, 'org-1', sidePort(sideA))).toBeNull();
    expect(await traceCable(client, null, sidePort(sideA))).toBeNull();
  });

  it('hides a circuit side of another organization', async () => {
    const sideA = { ...circuitSide('A'), organizationId: 'org-2' };
    const { client } = fixtureClient([{ id: 'c1', a: eth0, b: sidePort(sideA) }], [], [], [sideA]);

    const trace = await traceCable(client, 'org-1', eth0);

    expect(trace?.segments[0].far).toBeNull();
  });

  it('stops ambiguous without a segment when the start port carries two live cables', async () => {
    const { client } = fixtureClient([
      { id: 'c1', a: eth0, b: swp1 },
      { id: 'c2', a: eth0, b: swp7 },
    ]);

    const trace = await traceCable(client, 'org-1', eth0);

    expect(trace).toMatchObject({ complete: false, stopReason: 'ambiguous', segments: [] });
  });

  it('traces through the live cable when the port also holds a soft-deleted one', async () => {
    const { client } = fixtureClient([
      { id: 'dead', a: eth0, b: swp7, deleted: true },
      { id: 'live', a: eth0, b: swp1 },
    ]);

    const trace = await traceCable(client, 'org-1', eth0);

    expect(trace).toMatchObject({ complete: true, stopReason: 'endpoint', segments: [{ cable: { id: 'live' } }] });
  });

  it('stops at farEndMissing when the far port sits on a soft-deleted device', async () => {
    const { client } = fixtureClient([{ id: 'c1', a: eth0, b: { ...swp1, deviceDeleted: true } }]);

    const trace = await traceCable(client, 'org-1', eth0);

    expect(trace).toMatchObject({ complete: false, stopReason: 'farEndMissing', segments: [{ far: null }] });
  });
});
