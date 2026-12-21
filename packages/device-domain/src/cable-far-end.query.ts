import {
  CableTerminationType,
  type CableStatus,
  type CableType,
  type CircuitTerminationSide,
  type DeviceRole,
  type PrismaClient,
} from '@repo/database';

type PortClient = Pick<
  PrismaClient,
  | 'interface'
  | 'consolePort'
  | 'consoleServerPort'
  | 'powerPort'
  | 'powerOutlet'
  | 'frontPort'
  | 'rearPort'
  | 'circuitTermination'
>;

export type FarEndClient = PortClient & Pick<PrismaClient, 'cableTermination'>;

export interface PortRef {
  terminationType: CableTerminationType;
  terminationId: string;
}

/** A device port, or a circuit side (no device) for `CIRCUIT_TERMINATION`. */
export interface PortRow {
  id: string;
  name: string;
  device: { id: string; name: string; role: DeviceRole | null; zoneId: string | null } | null;
  circuit: { id: string; cid: string; termSide: CircuitTerminationSide } | null;
  /** Set only for an outlet on a PDU. */
  pdu?: { switchable: boolean | null; primaryIp4: { id: string; address: string } | null };
}

/** `supplierId: null` is the operator scope: no tenant pin. */
interface PortScope {
  supplierId: string | null;
  liveInterfacesOnly?: boolean;
}

export interface FarEnd {
  cable: { id: string; label: string | null; status: CableStatus; type: CableType | null; color: string | null };
  far: PortRef | null;
  /** Null when the cable is one-ended or the far port is outside the scope. */
  farPort: PortRow | null;
}

export function portRefKey({ terminationType, terminationId }: PortRef): string {
  return `${terminationType}:${terminationId}`;
}

export function groupIdsByType(refs: PortRef[]): Map<CableTerminationType, string[]> {
  const idsByType = new Map<CableTerminationType, string[]>();
  for (const { terminationType, terminationId } of refs) {
    const ids = idsByType.get(terminationType);
    if (ids) ids.push(terminationId);
    else idsByType.set(terminationType, [terminationId]);
  }
  return idsByType;
}

/** Sorts refs' live ports into the supplier's and other suppliers' (keyed `type:id`); a ref to a deleted port is in neither. */
export async function portOwnership(
  client: PortClient,
  refs: PortRef[],
  supplierId: string,
): Promise<{ owned: Set<string>; foreign: Set<string> }> {
  const owned = new Set<string>();
  const foreign = new Set<string>();
  for (const [terminationType, ids] of groupIdsByType(refs)) {
    const mine = new Set((await findPortRows(client, terminationType, ids, { supplierId })).map((port) => port.id));
    for (const port of await findPortRows(client, terminationType, ids, { supplierId: null })) {
      (mine.has(port.id) ? owned : foreign).add(portRefKey({ terminationType, terminationId: port.id }));
    }
  }
  return { owned, foreign };
}

const portSelect = {
  id: true,
  name: true,
  device: { select: { id: true, name: true, role: true, zoneId: true } },
} as const;

const onDevice = (rows: Array<{ id: string; name: string; device: PortRow['device'] }>): PortRow[] =>
  rows.map((row) => ({ ...row, circuit: null }));

// Same query, so a far-end PDU's web UI link costs no extra round trip.
const outletSelect = {
  ...portSelect,
  device: {
    select: {
      ...portSelect.device.select,
      pdu: { select: { switchable: true } },
      primaryIp4: { select: { id: true, address: true } },
    },
  },
} as const;

/** Ports of one termination type among `ids` on the supplier's devices; circuit sides on its circuits. */
export async function findPortRows(
  client: PortClient,
  type: CableTerminationType,
  ids: string[],
  { supplierId, liveInterfacesOnly }: PortScope,
): Promise<PortRow[]> {
  const where = supplierId === null ? { id: { in: ids } } : { id: { in: ids }, device: { supplierId } };
  switch (type) {
    case CableTerminationType.INTERFACE:
      return onDevice(
        await client.interface.findMany({
          where: liveInterfacesOnly ? { ...where, deletedAt: null } : where,
          select: portSelect,
        }),
      );
    case CableTerminationType.CONSOLE_PORT:
      return onDevice(await client.consolePort.findMany({ where, select: portSelect }));
    case CableTerminationType.CONSOLE_SERVER_PORT:
      return onDevice(await client.consoleServerPort.findMany({ where, select: portSelect }));
    case CableTerminationType.POWER_PORT:
      return onDevice(await client.powerPort.findMany({ where, select: portSelect }));
    case CableTerminationType.POWER_OUTLET: {
      const outlets = await client.powerOutlet.findMany({ where, select: outletSelect });
      return outlets.map(({ device: { pdu, primaryIp4, ...device }, ...row }) => ({
        ...row,
        device,
        circuit: null,
        ...(pdu && { pdu: { switchable: pdu.switchable, primaryIp4 } }),
      }));
    }
    case CableTerminationType.FRONT_PORT:
      return onDevice(await client.frontPort.findMany({ where, select: portSelect }));
    case CableTerminationType.REAR_PORT:
      return onDevice(await client.rearPort.findMany({ where, select: portSelect }));
    case CableTerminationType.CIRCUIT_TERMINATION: {
      const sides = await client.circuitTermination.findMany({
        where:
          supplierId === null
            ? { id: { in: ids }, deletedAt: null }
            : { id: { in: ids }, deletedAt: null, circuit: { organizationId: supplierId } },
        select: { id: true, termSide: true, circuit: { select: { id: true, cid: true } } },
      });
      return sides.map(({ id, termSide, circuit }) => ({
        id,
        name: `Side ${termSide}`,
        device: null,
        circuit: { ...circuit, termSide },
      }));
    }
    default: {
      const unhandled: never = type;
      throw new Error(`Unhandled CableTerminationType: ${String(unhandled)}`);
    }
  }
}

/** The direct far end of each port's cable; undefined for an uncabled port. */
export async function resolveFarEnds(
  client: FarEndClient,
  refs: PortRef[],
  { supplierId }: Pick<PortScope, 'supplierId'>,
): Promise<(ref: PortRef) => FarEnd | undefined> {
  if (refs.length === 0) return () => undefined;

  const terminations = await client.cableTermination.findMany({
    where: {
      OR: [...groupIdsByType(refs)].map(([terminationType, ids]) => ({
        terminationType,
        terminationId: { in: ids },
      })),
      cable: { deletedAt: null },
    },
    select: {
      terminationType: true,
      terminationId: true,
      cable: {
        select: {
          id: true,
          label: true,
          status: true,
          type: true,
          color: true,
          terminations: { select: { terminationType: true, terminationId: true } },
        },
      },
    },
  });

  const ends = terminations.map(({ terminationType, terminationId, cable: { terminations: cableEnds, ...cable } }) => ({
    key: portRefKey({ terminationType, terminationId }),
    cable,
    far:
      cableEnds.find((end) => end.terminationType !== terminationType || end.terminationId !== terminationId) ?? null,
  }));

  const farRows = await Promise.all(
    [...groupIdsByType(ends.flatMap(({ far }) => (far ? [far] : [])))].map(async ([terminationType, ids]) =>
      (await findPortRows(client, terminationType, ids, { supplierId, liveInterfacesOnly: true })).map(
        (row): [string, PortRow] => [portRefKey({ terminationType, terminationId: row.id }), row],
      ),
    ),
  );
  const farPorts = new Map(farRows.flat());

  const farEnds = new Map(
    ends.map(({ key, cable, far }): [string, FarEnd] => [
      key,
      { cable, far, farPort: far ? (farPorts.get(portRefKey(far)) ?? null) : null },
    ]),
  );
  return (ref) => farEnds.get(portRefKey(ref));
}

type ConnectionDevice = NonNullable<PortRow['device']>;

export const NOT_CABLED = {
  cable: null,
  connectedEndpoint: null,
  pathStatus: 'notCabled',
  occupied: false,
} as const;

/** The `Connection` read shared by every port kind; `pickDevice` narrows the far device to the caller's contract. */
export function toConnection<D>(end: FarEnd | undefined, pickDevice: (device: ConnectionDevice) => D) {
  if (!end) return NOT_CABLED;
  const cable = { id: end.cable.id, label: end.cable.label, status: end.cable.status };
  const { far, farPort } = end;
  const connectedEndpoint =
    far && farPort
      ? {
          cable,
          port: { id: farPort.id, name: farPort.name, type: far.terminationType },
          device: farPort.device && pickDevice(farPort.device),
          circuit: farPort.circuit,
          ...(farPort.pdu && { pdu: farPort.pdu }),
        }
      : null;
  return {
    cable,
    connectedEndpoint,
    pathStatus: connectedEndpoint ? ('complete' as const) : ('farEndMissing' as const),
    occupied: true,
  };
}
