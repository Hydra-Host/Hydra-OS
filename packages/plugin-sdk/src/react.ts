import { createContext, useContext } from 'react';

import type { SlotContributionEntry, SlotContributionsReader, SlotId } from './slots';

const EMPTY_READER: SlotContributionsReader = { read: () => [] };

/** @experimental */
export const SlotContributionsContext = createContext<SlotContributionsReader>(EMPTY_READER);

/** `useSlotContributions(slot)` returns no entries outside a host provider.
 * @experimental */
export function useSlotContributions<K extends SlotId>(slot: K): readonly SlotContributionEntry<K>[] {
  return useContext(SlotContributionsContext).read(slot);
}

/** @experimental */
export interface PluginActionGate {
  visible: boolean;
  disabled: boolean;
}

/** The permissions of the caller in the organization that gates the plugin routes.
 * @experimental */
export interface PluginPermissions {
  can(resource: string, action: string): boolean;
  /** While the permissions load, an action is visible and disabled, so it does not flash. */
  gate(resource: string, action: string): PluginActionGate;
  isLoading: boolean;
}

const NO_PERMISSIONS: PluginPermissions = {
  can: () => false,
  gate: () => ({ visible: false, disabled: true }),
  isLoading: false,
};

/** The host provides a hook, not a value, so only a page that asks reads the permissions.
 * @experimental */
export const PluginPermissionsContext = createContext<() => PluginPermissions>(() => NO_PERMISSIONS);

/** `usePluginPermissions()` denies each permission outside a host provider. The hub still checks each request.
 * @experimental */
export function usePluginPermissions(): PluginPermissions {
  const useHostPermissions = useContext(PluginPermissionsContext);
  return useHostPermissions();
}
