export const PLUGIN_FIREWALL_RENDERER = Symbol.for('@hydrahost/plugin-sdk/PLUGIN_FIREWALL_RENDERER');

/** Mirrors api-client's `FirewallFormat`; kept local so the plugin SDK remains dependency-free. */
export type PluginFirewallFormat = 'ufw' | 'iptables';

export interface PluginRenderFirewallRequest {
  deviceId: string;
  format: PluginFirewallFormat;
}

export interface PluginFirewallCommand {
  command: string;
  comment?: string;
}

export interface PluginFirewallBlock {
  id: string;
  title: string;
  description?: string;
  vpcOnly: boolean;
  commands: PluginFirewallCommand[];
}

export interface PluginRenderFirewallResult {
  deviceId: string;
  isVpc: boolean;
  format: PluginFirewallFormat;
  blocks: PluginFirewallBlock[];
}

/** @experimental */
export interface PluginRenderFirewallApplyPayloadRequest {
  deviceId: string;
}

/** One typed filter rule of the apply payload. Never shell text.
 * @experimental */
export interface PluginFirewallApplyRule {
  /** `accept` and `drop` are terminal. `pass` is no accept: no later rule or list default sees the packet, and the
   * host's own rules (NetBird, Docker) decide in the built-in chain. */
  action: 'accept' | 'drop' | 'pass';
  protocol?: 'tcp' | 'udp' | 'icmp' | 'any';
  /** Ports or inclusive ranges; only with `tcp` or `udp`. Omitted matches every port; an empty list is invalid. */
  ports?: (number | { from: number; to: number })[];
  source?: string;
  destination?: string;
  in_interface?: string;
  out_interface?: string;
  comment?: string;
}

/** The typed ruleset a zone controller applies; mirrors the `setup.applyFirewall` input, first match wins.
 * @experimental */
export interface PluginFirewallApplyPayload {
  /** `false` validates only; the renderer returns `false` and the caller sets it. */
  apply: boolean;
  /** Seconds the agent waits for a fresh hub connection before it rolls back. */
  trial_timeout_s: number;
  /** Hub-path interface the trial probes over; probed, not exempted from the rules. */
  protected_interface: string;
  incoming: PluginFirewallApplyRule[];
  incoming_default: 'pass' | 'drop';
  routed: PluginFirewallApplyRule[];
  routed_default: 'pass' | 'drop';
  /** `exclude_destination` is the same-family IPv4 network that masquerade skips. */
  nat_masquerade: { source: string; out_interface: string; exclude_destination?: string }[];
  /** IPv4 `true` enables forwarding and `false` leaves the host state unchanged; IPv6 is unmanaged. */
  forwarding: { ipv4: boolean };
}

/** @experimental */
export type PluginFirewallApplyMissingCode =
  | 'no_zctrl_networks'
  | 'vpc_oob_upstream_interface_untagged'
  | 'vpc_oob_prefix_missing'
  | 'no_hub_path_interface'
  | 'unmappable_rule'
  | 'default_unset'
  | 'forwarding_unset'
  | 'payload_schema_invalid';

/** An input the device lacks; `message`, `path` and `detail` never carry rule or host values.
 * @experimental */
export interface PluginFirewallApplyMissingInput {
  code: PluginFirewallApplyMissingCode;
  message: string;
  path?: string;
  /** Static sub-kind of the failure, such as a schema issue kind; set for `payload_schema_invalid` only. */
  detail?: string;
}

/** The validated payload, or the inputs that block it; never a partial plan.
 * @experimental */
export type PluginRenderFirewallApplyPayloadResult =
  | { ok: true; payload: PluginFirewallApplyPayload }
  | { ok: false; missing: PluginFirewallApplyMissingInput[] };

/** Host-owned firewall renderer. Operator plugins must authenticate callers before invoking it. */
export interface PluginFirewallRenderer {
  renderForDevice(input: PluginRenderFirewallRequest): Promise<PluginRenderFirewallResult>;
  /** Renders the apply payload or the missing inputs; rejects 400 (not a zone controller, or zoneless), 404 (unknown device).
   * @experimental */
  renderApplyPayloadForDevice(
    input: PluginRenderFirewallApplyPayloadRequest,
  ): Promise<PluginRenderFirewallApplyPayloadResult>;
}
