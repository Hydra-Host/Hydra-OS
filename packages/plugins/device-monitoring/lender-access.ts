// The one copy of the id: the augmentation key, this plugin's manifest and the lender plugin all read it.
export const LENDER_DEVICE_ACCESS_CONTRACT = 'lender-device-associations/device-access/v1';

export interface LenderDeviceAccess {
  deviceIdsForOrganization(organizationId: string): Promise<readonly string[]>;
}

declare module '@hydrahost/plugin-sdk' {
  interface PluginContractImplementations {
    [LENDER_DEVICE_ACCESS_CONTRACT]: LenderDeviceAccess;
  }
}
