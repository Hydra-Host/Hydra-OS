import type { DbLayerSwitch } from '@hydrahost/plugins-config';
import type { PluginManagementState } from '@repo/api-client';

export type Recovery = PluginManagementState['recovery'];

// null when the switch is not set: the hub then boots on the applied revision
export function recoveryOf(switchValue: DbLayerSwitch): Recovery {
  switch (switchValue.mode) {
    case 'applied':
      return null;
    case 'off':
      return 'off';
    case 'pinned':
      return switchValue.revision;
    default: {
      const unknown: never = switchValue;
      throw new Error(`Unknown plugin database layer switch: ${JSON.stringify(unknown)}`);
    }
  }
}
