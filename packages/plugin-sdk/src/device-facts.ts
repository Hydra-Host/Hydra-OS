/** Bound by the hub. Lets a plugin with no database access read the device an event names.
 * @experimental */
export const PLUGIN_DEVICE_FACTS = Symbol.for('@hydrahost/plugin-sdk/PLUGIN_DEVICE_FACTS');

/** Empty, like HydraOsEventMap: declare the fields you read (https://brokkr.hydrahost.com/extend/events-gates-and-host-services).
 * @experimental */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface DeviceFacts {}

/** @experimental */
export interface PluginDeviceFacts {
  /** Null when the device does not exist. Throws when the read fails. */
  read(deviceId: string): Promise<DeviceFacts | null>;
}
