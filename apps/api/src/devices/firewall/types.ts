// Source of truth for the firewall shapes (planner makes, builders.ts serializes); rules carry no CLI syntax.

/** Command dialect a ruleset is serialized to. */
export type FirewallFormat = 'ufw' | 'iptables';

export type FirewallAction = 'allow' | 'deny' | 'reject' | 'limit';
export type FirewallProto = 'tcp' | 'udp';
export type FirewallDirection = 'in' | 'out';
export type FirewallDefaultDirection = 'incoming' | 'outgoing' | 'routed';
export type FirewallPolicy = 'allow' | 'deny';

/** Discriminated on `kind`, so the UI and executors need not re-parse shell; `comment` is operator-facing rationale. */
export type FirewallRule =
  // `ufw allow <name>` — a named application profile (e.g. OpenSSH).
  | { kind: 'named'; action: FirewallAction; name: string; comment?: string }
  // `ufw <action> [proto <p>] to any port <port>` — port open to all sources.
  | { kind: 'port'; action: FirewallAction; port: string; proto?: FirewallProto; comment?: string }
  // `ufw <action> [in on <iface>] from <src> [to any port <port>] [proto <p>]` — source-scoped.
  | {
      kind: 'from';
      action: FirewallAction;
      src: string;
      iface?: string;
      port?: string;
      proto?: FirewallProto;
      comment?: string;
    }
  // `ufw <action> <direction> on <iface> [to any port <port>] [proto <p>]` — interface-scoped (e.g. allow in on wt0).
  | {
      kind: 'interface';
      action: FirewallAction;
      direction: FirewallDirection;
      iface: string;
      port?: string;
      proto?: FirewallProto;
      comment?: string;
    }
  // `ufw route <action> in on <inIface> [out on <outIface>]` — forwarding rule; no outIface matches any egress.
  | { kind: 'route'; action: FirewallAction; inIface: string; outIface?: string; comment?: string }
  // `ufw default <policy> <direction>` — chain default policy.
  | { kind: 'default'; direction: FirewallDefaultDirection; policy: FirewallPolicy }
  // Flush to a clean slate before applying (`ufw --force reset`).
  | { kind: 'reset'; comment?: string }
  // Enable firewall logging (`ufw logging on`).
  | { kind: 'logging'; comment?: string }
  // `ufw --force enable`. In the iptables dialect this is the persist step.
  | { kind: 'enable' }
  // `sysctl -w <key>=<value>` (+ persisted) — kernel forwarding toggle.
  | { kind: 'sysctl'; key: string; value: string; comment?: string }
  // NAT/FORWARD rule ufw can't express, delete-then-add. `insertAt` is a 1-based chain position: FORWARD needs it,
  // as docker forces its policy to DROP and an appended accept never runs.
  | { kind: 'iptables'; table?: string; chain: string; rule: string; insertAt?: number; comment?: string }
  // Any other raw shell command.
  | { kind: 'shell'; command: string; comment?: string }
  // Installs `rules` as a oneshot systemd service ordered after docker and netbird, which flush iptables at boot.
  | { kind: 'boot-script'; name: string; rules: FirewallRule[]; comment?: string };

/** One copyable text block. Order is significant — see planner.ts. */
export interface FirewallBlock {
  /** Stable identifier, e.g. 'firewall-rules', 'nat-forwarding', 'enable'. */
  id: string;
  /** Human title shown above the block, e.g. "Firewall Rules". */
  title: string;
  /** Optional one-line explanation of what the block does. */
  description?: string;
  /** True when the block is only emitted for VPC-network zones. */
  vpcOnly: boolean;
  /** Ordered rules. */
  rules: FirewallRule[];
}

/** Concatenating every block, in order, is the full ruleset to apply. */
export interface FirewallRuleset {
  deviceId: string;
  /** Whether the device's zone is a VPC network (drives the VPC-only blocks). */
  isVpc: boolean;
  blocks: FirewallBlock[];
}
