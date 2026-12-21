/** The host provides this per plugin, and only with the db:full grant. @experimental */
export const PLUGIN_DEVICE_TELEMETRY = Symbol.for('@hydrahost/plugin-sdk/DEVICE_TELEMETRY');

/** @experimental */
export interface PluginDeviceTelemetryMarkOptions {
  /** The zone the devices left, whose atom must go. */
  previousZoneId?: string | null;
}

/** Call a mark after the transaction that changed the rows commits; the host batches the rebuild. @experimental */
export interface PluginDeviceTelemetry {
  markDirty(deviceIds: Iterable<string | null | undefined>, options?: PluginDeviceTelemetryMarkOptions): void;
  markManufacturerDirty(manufacturerId: string): Promise<void>;
  markModelDirty(deviceModelId: string): Promise<void>;
  /** Runs `remove()` and rebuilds device atoms snapshotted before `remove` nulls deviceModelId. Rejects when the snapshot read or `remove` fails. */
  deleteModel<T>(deviceModelId: string, remove: () => Promise<T>): Promise<T>;
}
