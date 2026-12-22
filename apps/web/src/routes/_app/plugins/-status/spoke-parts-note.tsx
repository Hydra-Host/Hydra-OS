import type { PluginStatusRow } from '@repo/api-client';

export const SPOKE_PARTS_NOTE =
  'This plugin has a zone controller part or an agent part. The switch on this page controls only the hub part. BRIDGE_PLUGIN_<ID>_ENABLED on the zone controller host and the agent rollout control the other parts.';

function hasSpokeParts(row: PluginStatusRow): boolean {
  return row.spokeParts.zoneController || row.spokeParts.agent;
}

export function SpokePartsNote({ row }: { row: PluginStatusRow }) {
  if (!hasSpokeParts(row)) return null;
  return <p className="text-text-muted text-sm">{SPOKE_PARTS_NOTE}</p>;
}
