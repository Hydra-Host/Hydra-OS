/**
 * Reads the simulated UFM (devenv/modules/ufm-sim.nix) through the control center, and the ufm plugin's rows, for
 * the UFM partition scenario.
 *
 * The sim's state is the fabric as the bridge left it; plugin_ufm.membership and "Cluster" are what the hub
 * recorded. The scenario holds the two against each other.
 */

import { UFM_PLUGIN_ABSENT, UfmSimViewSchema, type UfmMember, type UfmSimState } from '@repo/local-lab-contract';
import { normalizeGuid } from '@repo/utils';
import { z } from 'zod';

import { CONTROL_CENTER_URL } from './control-center';
import type { HubDB } from './hub-db';

export type SimUfmPartitions = Pick<UfmSimState, 'partitions'>;

const MembershipRowsSchema = z.array(
  z.object({ pkey: z.string(), status: z.string(), cluster_id: z.string(), guids: z.array(z.string()) }),
);
export type UfmMembershipRow = z.infer<typeof MembershipRowsSchema>[number];

const ClusterRowsSchema = z.array(z.object({ retired: z.boolean() }));
const GuidRowsSchema = z.array(z.object({ guid: z.string() }));

/** 16 lowercase hex digits, as the plugin sends GUIDs to UFM and the sim lists them; a value that is no GUID stays as it came, so it can never match a member. */
export function plainGuid(value: string): string {
  return normalizeGuid(value) ?? value;
}

export function partitionMembers(state: SimUfmPartitions, pkey: string): Map<string, UfmMember> | null {
  const wanted = Number.parseInt(pkey.replace(/^0x/i, ''), 16);
  const partition = state.partitions.find((entry) => Number.parseInt(entry.pkey.slice(2), 16) === wanted);
  return partition === undefined ? null : new Map(partition.members.map((member) => [plainGuid(member.guid), member]));
}

/** GUIDs that are not a full, index0 member of the partition. */
export function missingFullMembers(state: SimUfmPartitions, pkey: string, guids: readonly string[]): string[] {
  const members = partitionMembers(state, pkey);
  return guids.map(plainGuid).filter((guid) => {
    const member = members?.get(guid);
    return member === undefined || member.membership !== 'full' || !member.index0;
  });
}

/** "<pkey>:<guid>" for each of the GUIDs still listed in any partition. */
export function guidsStillListed(state: SimUfmPartitions, guids: readonly string[]): string[] {
  const wanted = new Set(guids.map(plainGuid));
  return state.partitions.flatMap((partition) =>
    partition.members
      .filter((member) => wanted.has(plainGuid(member.guid)))
      .map((member) => `${partition.pkey}:${plainGuid(member.guid)}`),
  );
}

/** What ufm-sim holds, read through the control center so the scenario shares its client, schema and credential. */
export async function readSimUfm(): Promise<UfmSimState> {
  const response = await fetch(`${CONTROL_CENTER_URL}/api/ufm`, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`control center /api/ufm answered ${response.status}`);
  const view = UfmSimViewSchema.parse(await response.json());
  if (!view.available) throw new Error(UFM_PLUGIN_ABSENT);
  if (!view.enabled) {
    throw new Error('the UFM partition steps need the simulated UFM: set ufmSim.enable = true and apply it');
  }
  if (view.state === null) throw new Error(`ufm-sim is not readable: ${view.readError ?? 'no state returned'}`);
  return view.state;
}

/** The GUIDs the plugin reads for a host: its mlx5_* InfiniBand ports. */
export async function deviceIbGuids(hubDb: HubDB, deviceId: string): Promise<string[]> {
  const rows = GuidRowsSchema.parse(
    await hubDb.prisma.$queryRawUnsafe(
      `SELECT guid FROM "Interface"
        WHERE "deviceId" = $1 AND "deletedAt" IS NULL AND guid IS NOT NULL AND guid <> ''
          AND name LIKE 'mlx5\\_%' ESCAPE '\\' AND "linkType" = 'INFINIBAND'
        ORDER BY name`,
      deviceId,
    ),
  );
  return rows.map((row) => plainGuid(row.guid));
}

/** The plugin's row for the device's most recent rental, or null before it wrote one. */
export async function latestMembership(hubDb: HubDB, deviceId: string): Promise<UfmMembershipRow | null> {
  const rows = MembershipRowsSchema.parse(
    await hubDb.prisma.$queryRawUnsafe(
      `SELECT pkey, status, cluster_id, guids FROM plugin_ufm.membership
        WHERE device_id = $1 ORDER BY created_at DESC LIMIT 1`,
      deviceId,
    ),
  );
  return rows[0] ?? null;
}

export async function clusterRetired(hubDb: HubDB, clusterId: string): Promise<boolean | null> {
  const rows = ClusterRowsSchema.parse(
    await hubDb.prisma.$queryRawUnsafe(
      `SELECT "dateDeleted" IS NOT NULL AS retired FROM "Cluster" WHERE id = $1`,
      clusterId,
    ),
  );
  return rows[0]?.retired ?? null;
}
