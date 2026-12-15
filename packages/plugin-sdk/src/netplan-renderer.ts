export const PLUGIN_NETPLAN_RENDERER = Symbol.for('@hydrahost/plugin-sdk/PLUGIN_NETPLAN_RENDERER');

/** Mirrors api-client's `NetplanPhase`; kept local so the plugin SDK remains dependency-free. */
export type PluginNetplanPhase = 'live' | 'deploy';

export interface PluginRenderNetplanRequest {
  deviceId: string;
  phase: PluginNetplanPhase;
  /** Render the generated config even when an operator override is stored. */
  ignoreOverride?: boolean;
}

export interface PluginRenderNetplanResult {
  yaml: string;
  /** True when the host has no plan to deliver; `yaml` is then only a fallback. Only zone controllers are flagged. */
  noPlan?: boolean;
}

/** Host-owned Netplan renderer. Operator plugins must authenticate callers before invoking it. */
export interface PluginNetplanRenderer {
  renderForDevice(input: PluginRenderNetplanRequest): Promise<PluginRenderNetplanResult>;
}
