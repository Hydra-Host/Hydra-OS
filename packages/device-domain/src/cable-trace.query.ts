import type { DcimCableTraceStopReason } from '@repo/api-client';
import {
  type CableLengthUnit,
  type CableStatus,
  type CableTerminationType,
  type CableType,
  type CircuitTerminationSide,
  type DeviceRole,
  Prisma,
  type PrismaClient,
} from '@repo/database';
import { cableLengthMeters } from '@repo/utils';
import { DEVICE_PORT_TABLES } from './port-tables';

const MAX_TRACE_SEGMENTS = 32;

type TraceClient = Pick<
  PrismaClient,
  '$queryRaw' | 'cableTermination' | 'circuitTermination' | 'frontPort' | 'rearPort'
>;

export interface TracePortRef {
  type: CableTerminationType;
  id: string;
}

export interface TraceCircuit {
  id: string;
  cid: string;
  termSide: CircuitTerminationSide;
}

/** A device port, or a circuit side when `port.type` is `CIRCUIT_TERMINATION`. */
export interface TraceEnd {
  device: { id: string; name: string; role: DeviceRole | null } | null;
  circuit: TraceCircuit | null;
  port: { id: string; name: string; type: CableTerminationType };
}

export interface TraceCable {
  id: string;
  label: string | null;
  status: CableStatus;
  type: CableType | null;
  length: number | null;
  lengthUnit: CableLengthUnit | null;
}

export interface TraceSegment {
  near: TraceEnd;
  cable: TraceCable;
  far: TraceEnd | null;
}

export interface PatchPanelHop {
  frontPort: { id: string; name: string };
  rearPort: { id: string; name: string };
  position: number;
}

/** A circuit carries the path from the side it was entered on to its peer side. */
export interface CircuitHop {
  circuit: { id: string; cid: string };
  fromSide: CircuitTerminationSide;
  toSide: CircuitTerminationSide;
}

export type TraceHop = PatchPanelHop | CircuitHop;

export type TraceStopReason = DcimCableTraceStopReason;

const COMPLETE_STOPS: ReadonlySet<TraceStopReason> = new Set(['endpoint', 'providerNetwork']);

/** `hops[i]` is the pass-through (patch panel or circuit) between `segments[i]` and `segments[i + 1]`. */
export interface CablePath {
  complete: boolean;
  stopReason: TraceStopReason;
  segments: TraceSegment[];
  hops: TraceHop[];
}

export interface RelatedCablePath {
  origin: TraceEnd | null;
  destination: TraceEnd | null;
  segmentCount: number;
}

export interface CableTrace extends CablePath {
  origin: TraceEnd;
  totalLengthM: number | null;
  lengthDefinitive: boolean;
  relatedPaths: RelatedCablePath[];
}

interface PortRow {
  id: string;
  name: string;
  deviceId: string;
  deviceName: string;
  deviceRole: DeviceRole | null;
  supplierId: string | null;
}

interface CircuitSideRow {
  id: string;
  termSide: CircuitTerminationSide;
  circuitId: string;
  cid: string;
  organizationId: string | null;
}

async function findVisibleCircuitSide(
  client: TraceClient,
  supplierId: string | null,
  id: string,
): Promise<TraceEnd | null> {
  const [row] = await client.$queryRaw<CircuitSideRow[]>`
    SELECT ct.id, ct."termSide", c.id AS "circuitId", c.cid, c."organizationId"
    FROM "CircuitTermination" ct
    JOIN "Circuit" c ON c.id = ct."circuitId"
    WHERE ct.id = ${id} AND ct."deletedAt" IS NULL
  `;
  if (!row || (supplierId !== null && row.organizationId !== supplierId)) return null;
  return {
    device: null,
    circuit: { id: row.circuitId, cid: row.cid, termSide: row.termSide },
    port: { id: row.id, name: `Side ${row.termSide}`, type: 'CIRCUIT_TERMINATION' },
  };
}

/** The port and its device, or null when it is gone or sits on another supplier's device; `supplierId` null is the admin scope. */
async function findVisiblePort(
  client: TraceClient,
  supplierId: string | null,
  { type, id }: TracePortRef,
): Promise<TraceEnd | null> {
  if (type === 'CIRCUIT_TERMINATION') return findVisibleCircuitSide(client, supplierId, id);
  const live = type === 'INTERFACE' ? Prisma.sql`AND p."deletedAt" IS NULL` : Prisma.empty;
  const [row] = await client.$queryRaw<PortRow[]>`
    SELECT p.id, p.name, d.id AS "deviceId", d.name AS "deviceName", d.role AS "deviceRole", d."supplierId"
    FROM ${DEVICE_PORT_TABLES[type]} p
    JOIN "Device" d ON d.id = p."deviceId" AND d."deletedAt" IS NULL
    WHERE p.id = ${id} ${live}
  `;
  if (!row || (supplierId !== null && row.supplierId !== supplierId)) return null;
  return {
    device: { id: row.deviceId, name: row.deviceName, role: row.deviceRole },
    circuit: null,
    port: { id: row.id, name: row.name, type },
  };
}

const terminationSelect = {
  cableSide: true,
  cable: {
    select: {
      id: true,
      label: true,
      status: true,
      type: true,
      length: true,
      lengthUnit: true,
      terminations: { select: { cableSide: true, terminationType: true, terminationId: true } },
    },
  },
} as const;

type Lookups = ReturnType<typeof createLookups>;

/** Per-trace caches: related paths share their trunk cables, so each termination and port is read once. */
function createLookups(client: TraceClient, supplierId: string | null) {
  const terminations = new Map<string, ReturnType<typeof loadTermination>>();
  const ports = new Map<string, Promise<TraceEnd | null>>();
  // Two rows are enough to tell a single live cable from several.
  const loadTermination = ({ type, id }: TracePortRef) =>
    client.cableTermination.findMany({
      where: { terminationType: type, terminationId: id, cable: { deletedAt: null } },
      select: terminationSelect,
      take: 2,
    });
  function cached<T>(cache: Map<string, Promise<T>>, ref: TracePortRef, load: () => Promise<T>): Promise<T> {
    const key = `${ref.type}:${ref.id}`;
    const hit = cache.get(key) ?? load();
    cache.set(key, hit);
    return hit;
  }
  return {
    client,
    termination: (ref: TracePortRef) => cached(terminations, ref, () => loadTermination(ref)),
    port: (ref: TracePortRef) => cached(ports, ref, () => findVisiblePort(client, supplierId, ref)),
  };
}

interface Step {
  hop: PatchPanelHop;
  next: TraceEnd;
  positions: number[];
}

const frontPortEnd = (device: TraceEnd['device'], port: { id: string; name: string }): TraceEnd => ({
  device,
  circuit: null,
  port: { ...port, type: 'FRONT_PORT' },
});

// Crosses a patch panel: a front port continues from its rear port, pushing its position; a rear port pops the
// position to pick the front port.
async function passThrough({ client }: Lookups, port: TraceEnd, positions: number[]): Promise<Step | TraceStopReason> {
  const { device } = port;
  if (port.port.type === 'FRONT_PORT') {
    const front = await client.frontPort.findUnique({
      where: { id: port.port.id },
      select: { rearPortPosition: true, rearPort: { select: { id: true, name: true } } },
    });
    if (!front) return 'farEndMissing';
    const position = front.rearPortPosition;
    return {
      hop: { frontPort: { id: port.port.id, name: port.port.name }, rearPort: front.rearPort, position },
      next: { device, circuit: null, port: { ...front.rearPort, type: 'REAR_PORT' } },
      positions: [...positions, position],
    };
  }
  const rear = { id: port.port.id, name: port.port.name };
  let position = positions.at(-1);
  if (position === undefined) {
    const found = await client.rearPort.findUnique({ where: { id: rear.id }, select: { positions: true } });
    if (found?.positions !== 1) return 'split';
    position = 1;
  }
  const front = await client.frontPort.findUnique({
    where: { rearPortId_rearPortPosition: { rearPortId: rear.id, rearPortPosition: position } },
    select: { id: true, name: true },
  });
  if (!front) return 'noFrontPort';
  return {
    hop: { frontPort: front, rearPort: rear, position },
    next: frontPortEnd(device, front),
    positions: positions.slice(0, -1),
  };
}

const isPassThrough = (type: CableTerminationType) =>
  type === 'FRONT_PORT' || type === 'REAR_PORT' || type === 'CIRCUIT_TERMINATION';

const PEER_SIDE: Record<CircuitTerminationSide, CircuitTerminationSide> = { A: 'Z', Z: 'A' };

type CircuitStep = { hop: CircuitHop; next: TraceEnd } | 'providerNetwork' | 'noCircuitPeer';

/** Crosses a circuit to its peer side; a peer on a provider network completes the path there. */
async function crossCircuit({ client }: Lookups, side: TraceEnd): Promise<CircuitStep> {
  if (!side.circuit) return 'noCircuitPeer';
  const toSide = PEER_SIDE[side.circuit.termSide];
  const peer = await client.circuitTermination.findFirst({
    where: { circuitId: side.circuit.id, termSide: toSide, deletedAt: null },
    select: { id: true, providerNetworkId: true },
  });
  if (!peer) return 'noCircuitPeer';
  if (peer.providerNetworkId) return 'providerNetwork';
  const circuit = { id: side.circuit.id, cid: side.circuit.cid };
  return {
    hop: { circuit, fromSide: side.circuit.termSide, toSide },
    next: {
      device: null,
      circuit: { ...circuit, termSide: toSide },
      port: { id: peer.id, name: `Side ${toSide}`, type: 'CIRCUIT_TERMINATION' },
    },
  };
}

/** Follows cables from `start` through patch panels and circuits until an endpoint or a `TraceStopReason`. */
async function walkCablePath(lookups: Lookups, start: TraceEnd, stack: number[] = []): Promise<CablePath> {
  const segments: TraceSegment[] = [];
  const hops: TraceHop[] = [];
  const stop = (stopReason: TraceStopReason): CablePath => ({
    complete: COMPLETE_STOPS.has(stopReason),
    stopReason,
    segments,
    hops,
  });
  const seenCables = new Set<string>();
  let positions = stack;
  let near = start;
  for (;;) {
    const live = await lookups.termination(near.port);
    if (live.length > 1) return stop('ambiguous');
    const [termination] = live;
    if (!termination) return stop('notCabled');
    if (seenCables.has(termination.cable.id)) return stop('loop');
    const { terminations, length, ...cable } = termination.cable;
    seenCables.add(cable.id);
    const other = terminations.find((t) => t.cableSide !== termination.cableSide);
    const far = other ? await lookups.port({ type: other.terminationType, id: other.terminationId }) : null;
    segments.push({ near, cable: { ...cable, length: length?.toNumber() ?? null }, far });
    if (!far) return stop('farEndMissing');
    if (!isPassThrough(far.port.type)) return stop('endpoint');
    if (segments.length === MAX_TRACE_SEGMENTS) return stop('maxSegments');
    if (far.port.type === 'CIRCUIT_TERMINATION') {
      const crossing = await crossCircuit(lookups, far);
      if (typeof crossing === 'string') return stop(crossing);
      hops.push(crossing.hop);
      near = crossing.next;
      continue;
    }
    const step = await passThrough(lookups, far, positions);
    if (typeof step === 'string') return stop(step);
    hops.push(step.hop);
    positions = step.positions;
    near = step.next;
  }
}

function pathLength(segments: TraceSegment[]): Pick<CableTrace, 'totalLengthM' | 'lengthDefinitive'> {
  const meters = segments.map(({ cable }) => cableLengthMeters(cable));
  const known = meters.filter((value) => value !== null);
  return {
    totalLengthM: known.length ? known.reduce((sum, value) => sum + value, 0) : null,
    lengthDefinitive: known.length === meters.length,
  };
}

const destination = (path: CablePath) => (path.complete ? (path.segments.at(-1)?.far ?? null) : null);

/** The whole path through one front port: back out of its own cable, then forward from its rear port. */
async function pathThroughFrontPort(
  lookups: Lookups,
  front: TraceEnd,
  step: Step,
  back?: CablePath,
): Promise<RelatedCablePath | null> {
  const [backPath, forward] = await Promise.all([
    back ?? walkCablePath(lookups, front),
    walkCablePath(lookups, step.next, step.positions),
  ]);
  const segmentCount = backPath.segments.length + forward.segments.length;
  return segmentCount ? { origin: destination(backPath), destination: destination(forward), segmentCount } : null;
}

/** Related paths: every path through a patch-panel port; none for an endpoint. `path` is the origin's own walk. */
async function relatedPaths(lookups: Lookups, origin: TraceEnd, path: CablePath): Promise<RelatedCablePath[]> {
  if (origin.port.type === 'FRONT_PORT') {
    const step = await passThrough(lookups, origin, []);
    if (typeof step === 'string') return [];
    const related = await pathThroughFrontPort(lookups, origin, step, path);
    return related ? [related] : [];
  }
  if (origin.port.type !== 'REAR_PORT') return [];
  const rearPort = { id: origin.port.id, name: origin.port.name };
  const fronts = await lookups.client.frontPort.findMany({
    where: { rearPortId: rearPort.id },
    orderBy: { rearPortPosition: 'asc' },
    select: { id: true, name: true, rearPortPosition: true },
  });
  const paths = await Promise.all(
    fronts.map(({ rearPortPosition: position, ...port }) => {
      const front = frontPortEnd(origin.device, port);
      return pathThroughFrontPort(lookups, front, {
        hop: { frontPort: port, rearPort, position },
        next: origin,
        positions: [position],
      });
    }),
  );
  return paths.filter((related) => related !== null);
}

/** Cable trace from a port, or null when the port is gone or not visible to `supplierId` (null is the admin scope). */
export async function traceCable(
  client: TraceClient,
  supplierId: string | null,
  start: TracePortRef,
): Promise<CableTrace | null> {
  const lookups = createLookups(client, supplierId);
  const origin = await lookups.port(start);
  if (!origin) return null;
  const path = await walkCablePath(lookups, origin);
  const related = await relatedPaths(lookups, origin, path);
  return { origin, ...path, ...pathLength(path.segments), relatedPaths: related };
}
