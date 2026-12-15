import type { DeviceMutation, InterfaceUpsert, MutationUpserts } from './collectors/collector.types';
import type { InterfaceNameResolver } from './collectors/interface-name';

// Later writer wins on the shallow merges (handlers must not emit `null` unless null is intended); duplicate array entries are resolved in `applyMutations`, except interfaces, which coalesce here by resolved name.
export function mergeMutations(
  buffered: DeviceMutation,
  next: DeviceMutation,
  resolveInterfaceName: InterfaceNameResolver = (name) => name,
): DeviceMutation {
  if (next.deviceUpdate) {
    buffered.deviceUpdate = { ...(buffered.deviceUpdate ?? {}), ...next.deviceUpdate };
  }

  if (next.serverUpdate) {
    buffered.serverUpdate = { ...(buffered.serverUpdate ?? {}), ...next.serverUpdate };
  }

  if (next.upserts) {
    buffered.upserts ??= {};
    mergeArrayBucket(buffered.upserts, next.upserts, 'cpus');
    mergeArrayBucket(buffered.upserts, next.upserts, 'gpus');
    mergeArrayBucket(buffered.upserts, next.upserts, 'storageDrives');
    mergeArrayBucket(buffered.upserts, next.upserts, 'interfaces');
    if (next.upserts.interfaces?.length) {
      buffered.upserts.interfaces = coalesceInterfaces(buffered.upserts.interfaces ?? [], resolveInterfaceName);
    }
    mergeArrayBucket(buffered.upserts, next.upserts, 'firmwares');
    mergeArrayBucket(buffered.upserts, next.upserts, 'pciDevices');
    mergeArrayBucket(buffered.upserts, next.upserts, 'uefiBootEntries');
    mergeArrayBucket(buffered.upserts, next.upserts, 'nvlinkEdges');
    mergeArrayBucket(buffered.upserts, next.upserts, 'natMappings');

    if (next.upserts.memoryConfig) buffered.upserts.memoryConfig = next.upserts.memoryConfig;
    if (next.upserts.solConfig) buffered.upserts.solConfig = next.upserts.solConfig;
    if (next.upserts.natMappingsObserved) buffered.upserts.natMappingsObserved = true;
  }

  if (next.warnings && next.warnings.length > 0) {
    buffered.warnings = [...(buffered.warnings ?? []), ...next.warnings];
  }

  // sticky: one partial chunk makes the merged list partial
  if (next.pciDevicesPartial) buffered.pciDevicesPartial = true;
  if (next.resetLifecycle) buffered.resetLifecycle = true;
  if (next.deviceModel) buffered.deviceModel = next.deviceModel;

  return buffered;
}

function mergeArrayBucket<K extends keyof MutationUpserts>(
  buffered: MutationUpserts,
  next: MutationUpserts,
  key: K,
): void {
  const nextArr = next[key];
  if (!Array.isArray(nextArr) || nextArr.length === 0) return;
  const bufferedArr = buffered[key];
  if (Array.isArray(bufferedArr)) {
    (buffered[key] as unknown[]) = [...bufferedArr, ...nextArr];
  } else {
    (buffered[key] as unknown[]) = [...nextArr];
  }
}

// one NIC reported under its kernel name and its udev altname lands on one row: later fields win, addresses accumulate
function coalesceInterfaces(upserts: InterfaceUpsert[], resolve: InterfaceNameResolver): InterfaceUpsert[] {
  const byName = new Map<string, InterfaceUpsert>();
  for (const upsert of upserts) {
    const name = resolve(upsert.name);
    const prior = byName.get(name);
    const ipAddresses = [...(prior?.ipAddresses ?? []), ...(upsert.ipAddresses ?? [])];
    byName.set(name, { ...prior, ...upsert, name, ...(ipAddresses.length ? { ipAddresses } : {}) });
  }
  return [...byName.values()];
}

export function countUpserts(upserts: MutationUpserts | undefined): Record<string, number> {
  if (!upserts) return {};
  const counts: Record<string, number> = {};
  for (const [key, value] of Object.entries(upserts)) {
    if (Array.isArray(value)) counts[key] = value.length;
    else if (value != null) counts[key] = 1;
  }
  return counts;
}
