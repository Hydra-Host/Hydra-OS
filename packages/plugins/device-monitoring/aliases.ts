export const DEVICE_ALIASES_CONTRACT = 'device-monitoring/device-aliases/v1';

export interface DeviceAliasProvider {
  resolveDevice(identifier: string): Promise<string | null>;
  labelValues(deviceIds: readonly string[]): Promise<ReadonlyMap<string, readonly string[]>>;
}

declare module '@hydrahost/plugin-sdk' {
  interface PluginContractImplementations {
    'device-monitoring/device-aliases/v1': DeviceAliasProvider;
  }
}
