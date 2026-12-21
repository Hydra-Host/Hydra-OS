/** Host-provided token for the platform live OS default.
 * Trust boundary matches `PLUGIN_DEVICE_OPS_REQUESTS` — the plugin must gate callers itself. */
export const PLUGIN_LIVE_OS_SETTINGS = Symbol.for('@hydrahost/plugin-sdk/PLUGIN_LIVE_OS_SETTINGS');

export interface PluginLiveOsOption {
  /** Live OS layer slug. */
  slug: string;
  /** Layer name from the layer manifest. */
  name: string;
}

export interface PluginPlatformLiveOs {
  /** Live OS the platform setting names; null when no platform default is set. */
  defaultLiveOs: string | null;
  /** Live OS that zones without their own setting boot. */
  effective: string;
  /** Live OS layers present in the layer catalog. */
  options: PluginLiveOsOption[];
}

export interface PluginSetPlatformLiveOsRequest {
  /** New platform live OS slug; null returns to the built-in default. */
  liveOs: string | null;
  /** Email written to the host audit log line. */
  triggeredByEmail: string;
}

export interface PluginZoneLiveOs {
  /** The zone's own live OS; null when the zone follows the platform default. */
  liveOs: string | null;
  /** Live OS the platform default resolves to. */
  platformDefault: string;
  /** Live OS layers present in the layer catalog. */
  options: PluginLiveOsOption[];
}

export interface PluginZoneLiveOsRequest {
  /** Zone in any organization. */
  zoneId: string;
}

export interface PluginSetZoneLiveOsRequest extends PluginZoneLiveOsRequest {
  /** New zone live OS slug; null returns the zone to the platform default. */
  liveOs: string | null;
  /** Email written to the host audit log line. */
  triggeredByEmail: string;
}

export interface PluginRepublishDeviceModelRequest {
  /** Device model whose live boot fields changed. */
  deviceModelId: string;
}

export interface PluginLiveOsSettings {
  getPlatformLiveOs(): Promise<PluginPlatformLiveOs>;
  setPlatformLiveOs(input: PluginSetPlatformLiveOsRequest): Promise<PluginPlatformLiveOs>;
  /** Rejects with a 404 when the zone is missing or deleted. */
  getZoneLiveOs(input: PluginZoneLiveOsRequest): Promise<PluginZoneLiveOs>;
  /** Writes the zone setting and republishes the boot records of the zone's servers without their own live OS. */
  setZoneLiveOs(input: PluginSetZoneLiveOsRequest): Promise<PluginZoneLiveOs>;
  /** Queues a background republish of the boot records of the model's devices, one device at a time; calls close
   * together run one sweep. Call it after the model write commits. Never rejects: a failed enqueue is logged. */
  republishDeviceModel(input: PluginRepublishDeviceModelRequest): Promise<void>;
}
