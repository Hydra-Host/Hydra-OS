import { CANONICAL_MAC_REGEX, parseCidrSpan } from '@repo/utils';
import { z } from 'zod';
import { ZCTRL_HOSTNAME_PATTERN } from '../hostname.js';

export { ZCTRL_HOSTNAME_PATTERN };

import { Sha256Hex } from './agent.js';

import { FailureDetailLevel } from '../failure-detail.js';

// setup.* payloads carry secrets and ride only on the agent channel, never Nomad payloads or logs.

// Every setup input carries the failure detail level; absent means DEFAULT_FAILURE_DETAIL_LEVEL.
const failure_detail_level = FailureDetailLevel.optional().describe(
  'How much host text a failure of this job returns (summary | stderr | journal); absent means stderr.',
);

export const NON_KEYPAIR_SECRET_KINDS = ['user_password', 'ipmi_password'] as const;

export const SetupSecretKind = z
  .enum(['ssh_keypair', ...NON_KEYPAIR_SECRET_KINDS])
  .describe('Which static secret a setup.rotateSecret job replaces.');
export type SetupSecretKind = z.infer<typeof SetupSecretKind>;

export const deliverZoneFacts = {
  input: z.object({
    zone_uuid: z
      .string()
      .uuid()
      .describe('The zone identity. The zone UUID is the identity in all new interfaces; never a hostname.'),
    nomad_node_pool: z.string().min(1).describe("Nomad node pool the zone controller's Nomad client joins."),
    nomad_datacenter: z.string().min(1).describe("Nomad datacenter for the zone controller's Nomad client."),
    nomad_create_from_role: z
      .string()
      .min(1)
      .describe(
        'Name of the Vault JWT role a task logs in through when its job names no role. ' +
          'Feeds create_from_role in the Nomad vault {} stanza.',
      ),
    failure_detail_level,
  }),
  output: z.object({
    applied: z.literal(true).describe('Present and true exactly when the facts were persisted on the host.'),
  }),
} as const;

export const deliverStaticSecrets = {
  input: z.object({
    user_password: z.string().min(1).describe('Zone controller user password (USER_PASSWORD in the DEB era).'),
    ipmi_password: z.string().min(1).describe('IPMI/BMC password (IPMI_PASSWORD in the DEB era).'),
    ssh_private_key: z.string().min(1).describe('Root SSH private key, PEM-encoded.'),
    ssh_public_key: z.string().min(1).describe('Root SSH public key (authorized_keys line format).'),
    failure_detail_level,
  }),
  output: z.object({
    applied: z.literal(true).describe('Present and true exactly when the secrets were persisted on the host.'),
  }),
} as const;

export const deliverNetbirdSetupKey = {
  input: z.object({
    setup_key: z.string().min(1).describe('NetBird setup key the zone controller enrolls with.'),
    management_url: z.string().url().describe('NetBird management URL (NB_MANAGEMENT_URL in the DEB era).'),
    failure_detail_level,
  }),
  output: z.object({
    applied: z.literal(true).describe('Present and true exactly when the key was persisted on the host.'),
  }),
} as const;

const PEM_CERTIFICATE_PATTERN = /^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----\s*$/;

export const deliverNomadCerts = {
  input: z.object({
    certificate: z.string().regex(PEM_CERTIFICATE_PATTERN).describe('Leaf certificate, PEM-encoded.'),
    private_key: z
      .string()
      .min(1)
      .describe('Private key for the leaf certificate, PEM-encoded. SECRET — never logged or echoed.'),
    ca_chain: z
      .array(z.string().regex(PEM_CERTIFICATE_PATTERN))
      .min(1)
      .describe('Issuing CA chain, one PEM certificate per entry, leaf-issuer first.'),
    server_ca_chain: z
      .array(z.string().regex(PEM_CERTIFICATE_PATTERN))
      .min(1)
      .optional()
      .describe(
        'The CA chain that signed the Nomad SERVERS, one PEM certificate per entry. Present when the leaf is issued by a CA the servers are not signed by (the hub root): the agent writes it as the ca_file (what the client verifies servers against), and writes only the ca_chain entries that are not in it after the leaf (what the client presents). Absent: ca_chain is both, as before. An agent that does not know the field ignores it, so the hub also puts the server chain in ca_chain.',
      ),
    expires_at: z
      .string()
      .datetime()
      .describe(
        'Expiry of the leaf certificate (ISO 8601). Re-delivered on the next reconnect once past half its lifetime, or via an explicit rotation dispatch.',
      ),
    failure_detail_level,
  }),
  output: z.object({
    applied: z.literal(true).describe('Present and true exactly when the material was installed on the host.'),
  }),
} as const;

export const deliverZctrlTls = {
  input: z.object({
    certificate: z
      .string()
      .regex(PEM_CERTIFICATE_PATTERN)
      .describe('Leaf certificate for the zone controller nginx server, PEM-encoded. Its only name is brokkr.lan.'),
    private_key: z
      .string()
      .min(1)
      .describe('Private key for the leaf certificate, PEM-encoded. SECRET — never logged or echoed.'),
    ca_chain: z
      .array(z.string().regex(PEM_CERTIFICATE_PATTERN))
      .min(1)
      .describe(
        'Certificates above the leaf, one PEM certificate per entry, leaf-issuer first: the hub intermediate, then any intermediates up to the Brokkr Root. The agent serves leaf then this chain, in this order.',
      ),
    expires_at: z
      .string()
      .datetime()
      .describe(
        'Expiry of the leaf certificate (ISO 8601). Re-delivered on the next reconnect once past half its lifetime, or via an explicit rotation dispatch.',
      ),
    failure_detail_level,
  }),
  output: z.object({
    applied: z.literal(true).describe('Present and true exactly when the files were written on the host.'),
  }),
} as const;

// Nomad client meta key the host render sets to "true" when its docker allow_caps lists chown; the hub reads it.
export const DOCKER_CAP_CHOWN_META_KEY = 'docker_cap_chown';

// Capabilities the host render lists in the docker plugin allow_caps; every cap_add of a services task is a member.
export const NOMAD_DOCKER_ALLOWED_CAPS = [
  'net_raw',
  'net_admin',
  'net_bind_service',
  'setuid',
  'setgid',
  'chown',
] as const;

// One rendered hosts line: an IPv4/IPv6 address, then hostname tokens. Anchors + char
// classes keep comments, markers, and control bytes out of the managed /etc/hosts block.
export const HOSTS_ENTRY_PATTERN = /^[0-9A-Fa-f:.]+( [A-Za-z0-9._-]+)+$/;

// Linux interface names: 1–15 bytes, no slash, whitespace, or colon (alias syntax).
export const INTERFACE_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,15}$/;

export const collectNetworkPath = {
  input: z.object({
    hub_address: z
      .string()
      .min(1)
      .describe('Hub address to route-lookup: an IP literal or a hostname the agent resolves first.'),
    failure_detail_level,
  }),
  output: z.object({
    interface: z
      .string()
      .regex(INTERFACE_NAME_PATTERN)
      .describe('Egress interface name for the hub path (the `dev` of `ip route get`).'),
    via: z.string().describe('Next-hop gateway address; empty when the hub is on-link.'),
    source_address: z.string().describe('Preferred source address for the hub path; empty when none was reported.'),
  }),
} as const;

export const NETWORK_INTERFACE_KINDS = ['physical', 'bond', 'vlan', 'bridge', 'other'] as const;
export const IP_FAMILIES = ['ipv4', 'ipv6'] as const;
export const IP_ADDRESS_ORIGINS = ['static', 'dhcp4', 'autoconf', 'unknown_dynamic', 'floating'] as const;

const ANY_CIDR = z.string().cidr();
const CIDR_BY_FAMILY = {
  ipv4: z.string().cidr({ version: 'v4' }),
  ipv6: z.string().cidr({ version: 'v6' }),
} as const;

const NetworkFactsAddress = z
  .object({
    cidr: z.string().cidr().describe('Address with prefix length, e.g. "192.0.2.10/24" or "2001:db8::10/64".'),
    family: z.enum(IP_FAMILIES).describe('Address family of `cidr`.'),
    origin: z
      .enum(IP_ADDRESS_ORIGINS)
      .describe(
        'How the host got the address. static = configured by hand or by static network config; dhcp4 = IPv4 address of the interface DHCP lease; ' +
          'autoconf = IPv6 address from router advertisement, detected by the mngtmpaddr, temporary or stable-privacy address flags ' +
          '(a kernel_ra address protocol also counts, but only newer iproute2 reports it); unknown_dynamic = finite-lifetime address with no known ' +
          'source, an address on an interface whose lease file exists but cannot be read or parsed, an IPv4 address on an interface that carries a `dhcp` default route and has no lease file ' +
          '(a static address there is reported this way too), or an IPv6 /128 `noprefixroute` address; floating = an address the agent recognizes as managed at runtime, ' +
          "for example a VRRP virtual IP added by the host's VRRP service; never render it as configuration. Runtime addresses that carry no marker are classified by the other rules. A consumer must render only `static` addresses as configuration; " +
          'dhcp4, autoconf, unknown_dynamic and floating are never rendered. An interface carrying a `dhcp` default route should be rendered with DHCP enabled.',
      ),
  })
  .superRefine((address, ctx) => {
    // An invalid cidr is already reported by the field schema; only check the family of a valid one.
    if (!ANY_CIDR.safeParse(address.cidr).success) return;
    if (!CIDR_BY_FAMILY[address.family].safeParse(address.cidr).success) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['cidr'], message: `cidr is not an ${address.family} cidr` });
    }
  });

const NetworkFactsInterface = z.object({
  name: z.string().regex(INTERFACE_NAME_PATTERN).describe('Kernel interface name, e.g. "eno1", "bond0", "bond0.121".'),
  mac: z
    .string()
    .regex(CANONICAL_MAC_REGEX)
    .nullish()
    .describe(
      'Permanent hardware address of a physical NIC, lowercase colon notation; a bond member reports its own address, not the bond address. ' +
        'Null or absent for bond, VLAN, bridge, tunnel and other logical links, and when no valid Ethernet address is known.',
    ),
  mtu: z.number().int().nonnegative().describe('Link MTU in bytes; 0 means the kernel reported none.'),
  oper_state: z
    .string()
    .describe('Operational state as `ip` reports it, lowercased: "up", "down", "unknown", "lowerlayerdown", ...'),
  kind: z
    .enum(NETWORK_INTERFACE_KINDS)
    .describe(
      'physical = a NIC with no virtual link type; other = any other reported virtual link, including a VLAN priority tag ' +
        '(VLAN id outside 1-4094, reported with no `vlan` block).',
    ),
  master: z
    .string()
    .regex(INTERFACE_NAME_PATTERN)
    .nullish()
    .describe(
      'The reported interface this one is enslaved to (bond, bridge, VRF or other master); null or absent when it has no master or the master is not a reported interface.',
    ),
  bond: z
    .object({
      mode: z.string().describe('Bonding mode as the kernel names it, e.g. "802.3ad" or "active-backup".'),
      members: z
        .array(z.string().regex(INTERFACE_NAME_PATTERN))
        .describe('Names of the reported interfaces enslaved to this bond; unreported members are left out.'),
    })
    .optional()
    .describe('Present when `kind` is "bond".'),
  vlan: z
    .object({
      id: z.number().int().min(1).max(4094).describe('802.1Q VLAN id.'),
      parent: z.string().regex(INTERFACE_NAME_PATTERN).describe('Name of the reported interface the VLAN sits on.'),
    })
    .optional()
    .describe('Present when the VLAN id and parent are available and the parent is a reported interface.'),
  addresses: z
    .array(NetworkFactsAddress)
    .describe('Configured IPv4 and IPv6 addresses. Link-local (scope link) addresses are left out.'),
});

const NetworkFactsDefaultRoute = z.object({
  gateway: z.string().ip().describe('Next-hop address of the default route.'),
  interface: z.string().regex(INTERFACE_NAME_PATTERN).describe('Interface the default route leaves through.'),
  family: z.enum(IP_FAMILIES).describe('Address family of the route.'),
  metric: z.number().int().nonnegative().describe('Route metric; 0 when the kernel route carries none.'),
  protocol: z
    .string()
    .min(1)
    .describe(
      'Route protocol as iproute2 names it ("dhcp", "ra", "static", "kernel", "boot", ...); a route added by plain `ip route add` is "boot". ' +
        'A consumer must not recreate "dhcp" or "ra" routes as static routes.',
    ),
});

export const collectNetworkFacts = {
  input: z.object({ failure_detail_level }),
  output: z.object({
    interfaces: z
      .array(NetworkFactsInterface)
      .describe(
        'Network interfaces of the host. Loopback and host-only virtual links (container, overlay, tunnel) are left out.',
      ),
    default_routes: z
      .array(NetworkFactsDefaultRoute)
      .describe(
        'Default routes (`ip route show default`) that leave through a reported interface; one entry per ECMP next hop.',
      ),
  }),
} as const;

export const NETWORK_CONFIG_TRIAL_TIMEOUT_DEFAULT_S = 120;

// Failure code the agent returns instead of starting a second trial while one is unresolved.
// A failure envelope, not an output field, so a hub that predates it still parses every output.
export const NETWORK_TRIAL_IN_FLIGHT_ERROR_CODE = 'NETWORK_TRIAL_IN_FLIGHT';

// The refusal's `details`: the unresolved trial's deadline, a timestamp and never config content.
export const NetworkTrialInFlightDetails = z.object({
  deadline: z.string().describe('ISO deadline of the unresolved trial, as its marker records it.'),
});
export type NetworkTrialInFlightDetails = z.infer<typeof NetworkTrialInFlightDetails>;

// Step names: the single-file apply reports install_netplan; the two-stage apply reports
// stage_a (plain apply of file A) then stage_b (file B under the confirm-or-revert trial).
export const NETWORK_CONFIG_STEP_NAMES = [
  'stage_netplan',
  'hosts_block',
  'install_netplan',
  'stage_a',
  'stage_b',
] as const;
export type NetworkConfigStepName = (typeof NETWORK_CONFIG_STEP_NAMES)[number];

export const NetworkConfigStepStatus = z
  .enum(['changed', 'unchanged', 'pending', 'confirmed', 'reverted', 'unknown'])
  .describe(
    'changed/unchanged = plain step outcome; pending/confirmed/reverted = trial lifecycle of stage_b; ' +
      'unknown = set by the hub watchdog when the agent never reported a terminal state.',
  );
export type NetworkConfigStepStatus = z.infer<typeof NetworkConfigStepStatus>;

export const deliverNetworkConfig = {
  input: z.object({
    netplan_yaml: z
      .string()
      .min(1)
      .describe(
        'Hub-rendered netplan YAML (file A when protected_netplan_yaml is non-empty). ' +
          'The agent stages it verbatim and refuses empty or degenerate renders.',
      ),
    hosts_entries: z
      .array(z.string().regex(HOSTS_ENTRY_PATTERN))
      .describe(
        'Rendered boot-domain and zone-peer hosts lines for the managed /etc/hosts block, e.g. ' +
          '"127.0.0.1 boot.example.test alias.example.test" and "10.0.0.5 peer-name"; may be empty.',
      ),
    apply: z
      .boolean()
      .default(false)
      .describe('false = stage for the host-manager flip only; true also installs to /etc/netplan and applies.'),
    protected_netplan_yaml: z
      .string()
      .default('')
      .describe(
        'File B: netplan YAML for the protected interface and its dependents, applied under the ' +
          'confirm-or-revert trial. Empty = no protected interface; single-file semantics.',
      ),
    trial_timeout_s: z
      .number()
      .int()
      .min(1)
      .max(3600)
      .default(NETWORK_CONFIG_TRIAL_TIMEOUT_DEFAULT_S)
      .describe('Seconds the agent waits for a fresh hub connection over the default route before reverting file B.'),
    protected_interface: z
      .string()
      .regex(/^([A-Za-z0-9_.-]{1,15})?$/)
      .default('')
      .describe(
        'Name of the protected (hub-path) interface for the reachability probe and bond detection; may be empty.',
      ),
    failure_detail_level,
  }),
  output: z.object({
    applied: z
      .boolean()
      .describe(
        'True exactly when the installed netplan is now the delivered config (install_netplan converged, or ' +
          'stage_b confirmed/unchanged). False on a stage-only run (apply=false) and when stage_b reverted.',
      ),
    steps: z
      .array(
        z.object({
          step: z
            .string()
            .min(1)
            .describe('Stable step name: "stage_netplan", "hosts_block", "install_netplan", "stage_a", "stage_b".'),
          status: NetworkConfigStepStatus,
          detail: z
            .string()
            .optional()
            .describe(
              'Optional human-readable note; never payload content. reverted = reason + staged-file path; ' +
                'pending = "pending confirmation until <ISO timestamp>"; confirmed = elapsed time.',
            ),
        }),
      )
      .describe('Ordered per-step report for operator visibility and no-op auditing.'),
  }),
} as const;

// Content-free fingerprint of one netplan file: the hub must compare bytes without receiving
// them, so identity is sha256 plus length and nothing else.
export const NetplanFileDigest = z.object({
  name: z.string().min(1).describe('Basename of the file, e.g. "00-hydra.yaml"; never a directory.'),
  present: z
    .boolean()
    .describe(
      'True exactly when the file exists on the host; a zone controller that never had a config installed is normal.',
    ),
  sha256: z
    .union([Sha256Hex, z.literal('')])
    .describe('Lowercase hex sha256 of the file bytes; empty when the file is absent.'),
  size_bytes: z.number().int().nonnegative().describe('Size of the file in bytes; 0 when the file is absent.'),
});
export type NetplanFileDigest = z.infer<typeof NetplanFileDigest>;

// One netplan file on both sides of a delivery: what the hub staged and what netplan reads.
export const NetplanFilePair = z.object({
  staged: NetplanFileDigest.describe('The hub-staged render under the agent state dir.'),
  installed: NetplanFileDigest.describe('The copy netplan reads from /etc/netplan.'),
  matches: z
    .boolean()
    .describe(
      'True exactly when both files are present and byte-identical; false when either is absent. ' +
        'The per-file `present` flags separate "nothing installed" from "installed bytes differ".',
    ),
});

// Trial state from the persisted marker: its presence means a confirm-or-revert trial may still
// revert this host, so no apply or fan-out may start underneath it.
export const NETPLAN_TRIAL_KINDS = ['netplan-try', 'timer'] as const;
export type NetplanTrialKind = (typeof NETPLAN_TRIAL_KINDS)[number];

export const NetplanTrialState = z.object({
  open: z
    .boolean()
    .describe('True when the pending-trial marker exists, i.e. the last apply never reached a terminal outcome.'),
  kind: z
    .enum([...NETPLAN_TRIAL_KINDS, ''])
    .describe('Marker mechanism: "netplan-try" or "timer"; empty when no marker, or when the marker is unreadable.'),
  deadline: z
    .union([z.string().datetime(), z.literal('')])
    .describe('ISO 8601 instant after which the trial reverts; empty when no marker, or the marker carries none.'),
  target_path: z
    .string()
    .describe('The file the trial keeps or restores; empty when no marker, or the marker is unreadable.'),
});

export const inspectNetworkConfig = {
  input: z
    .object({ failure_detail_level })
    .describe('The agent reports the netplan state it already holds; the only field is the failure detail level.'),
  output: z.object({
    netplan: NetplanFilePair.describe('File A: hub-staged render vs the installed 00-hydra.yaml.'),
    protected_netplan: NetplanFilePair.describe(
      'File B: hub-staged protected render vs the installed 01-hydra-protected.yaml.',
    ),
    pending_trial: NetplanTrialState.describe('The confirm-or-revert marker, so the hub can say "a trial is open".'),
    unmanaged_netplan_files: z
      .array(z.string().min(1))
      .describe(
        'Basenames of other *.yaml files in /etc/netplan that the agent does not manage, sorted ascending; ' +
          'a stale legacy file is visible here before an apply.',
      ),
  }),
} as const;

export const FIREWALL_TRIAL_TIMEOUT_DEFAULT_S = 120;
export const FIREWALL_MAX_RULES = 512;
export const FIREWALL_MAX_PORTS_PER_RULE = 16;
export const FIREWALL_MAX_NAT_RULES = 16;
export const FIREWALL_COMMENT_PATTERN = /^[A-Za-z0-9 _.:/-]*$/;
export const FIREWALL_COMMENT_MAX_LENGTH = 64;

// Longest valid CIDR text: an IPv6 address with an embedded IPv4 tail plus "/128".
const FIREWALL_CIDR_MAX_LENGTH = 49;

export const FirewallAction = z
  .enum(['accept', 'drop', 'pass'])
  .describe(
    'What a matching rule does. accept and drop are terminal: no later rule or host chain sees the packet. pass returns it to the built-in chain (iptables RETURN) so the host rules decide.',
  );
export type FirewallAction = z.infer<typeof FirewallAction>;

export const FirewallDefaultAction = z
  .enum(['pass', 'drop'])
  .describe('What a list does with traffic no rule matched: pass = return to the built-in chain, drop = discard.');
export type FirewallDefaultAction = z.infer<typeof FirewallDefaultAction>;

export const FirewallProtocol = z.enum(['tcp', 'udp', 'icmp', 'any']).describe('Layer-4 protocol a rule matches.');
export type FirewallProtocol = z.infer<typeof FirewallProtocol>;

const FirewallPort = z.number().int().min(1).max(65535);

export const FirewallPortRange = z
  .object({
    from: FirewallPort.describe('First port of the range.'),
    to: FirewallPort.describe('Last port of the range; not below from.'),
  })
  .strict()
  .refine((r) => r.from <= r.to, { message: 'port range "from" must not exceed "to"', path: ['to'] })
  .describe('Inclusive port range.');
export type FirewallPortRange = z.infer<typeof FirewallPortRange>;

// A leading "-" would read as an option when the name reaches an iptables argument.
export const FirewallInterfaceName = z
  .string()
  .regex(INTERFACE_NAME_PATTERN, { message: 'must be a Linux interface name (1-15 of A-Za-z0-9_.-)' })
  .regex(/^[^-]/, { message: 'interface name must not start with "-"' });

const FirewallCidr = z
  .string()
  .max(FIREWALL_CIDR_MAX_LENGTH)
  .refine((v) => parseCidrSpan(v) !== null, { message: 'must be an IPv4 or IPv6 CIDR such as 10.0.0.0/8' });

const FirewallIpv4Cidr = FirewallCidr.refine((v) => parseCidrSpan(v)?.version === 4, {
  message: 'must be an IPv4 CIDR such as 10.0.0.0/8',
});

export const FirewallRule = z
  .object({
    action: FirewallAction,
    protocol: FirewallProtocol.default('any'),
    ports: z
      .array(z.union([FirewallPort, FirewallPortRange]))
      .min(1)
      .max(FIREWALL_MAX_PORTS_PER_RULE)
      .optional()
      .describe(
        'Ports or port ranges to match, any of them. Omit to match every port; an empty list is rejected. Only with tcp or udp.',
      ),
    source: FirewallCidr.optional().describe('Match packets from this network.'),
    destination: FirewallCidr.optional().describe('Match packets to this network.'),
    in_interface: FirewallInterfaceName.optional().describe('Match packets arriving on this interface.'),
    out_interface: FirewallInterfaceName.optional().describe(
      'Match packets leaving on this interface. Not allowed in incoming rules.',
    ),
    comment: z
      .string()
      .max(FIREWALL_COMMENT_MAX_LENGTH)
      .regex(FIREWALL_COMMENT_PATTERN, { message: 'comment may only use A-Za-z0-9 space _ . : / -' })
      .optional()
      .describe('Shown to operators only; never executed.'),
  })
  .strict()
  .superRefine((rule, ctx) => {
    if (rule.ports !== undefined && rule.protocol !== 'tcp' && rule.protocol !== 'udp') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'ports are only allowed when protocol is tcp or udp',
        path: ['ports'],
      });
    }
    if (rule.source !== undefined && rule.destination !== undefined) {
      if (parseCidrSpan(rule.source)?.version !== parseCidrSpan(rule.destination)?.version) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'source and destination must be the same IP family',
          path: ['destination'],
        });
      }
    }
  })
  .describe('One typed filter rule. Never shell text.');
export type FirewallRule = z.infer<typeof FirewallRule>;

export const FirewallNatMasquerade = z
  .object({
    source: FirewallIpv4Cidr.describe('IPv4 network whose traffic is masqueraded.'),
    out_interface: FirewallInterfaceName.describe('Interface the masqueraded traffic leaves on.'),
    exclude_destination: FirewallIpv4Cidr.optional().describe(
      'Do not masquerade when the destination is in this IPv4 network (same family as source).',
    ),
  })
  .strict();
export type FirewallNatMasquerade = z.infer<typeof FirewallNatMasquerade>;

export const FirewallForwarding = z
  .object({
    ipv4: z
      .boolean()
      .describe('true turns IPv4 forwarding on; false leaves it as it is. IPv6 forwarding is not managed.'),
  })
  .strict();
export type FirewallForwarding = z.infer<typeof FirewallForwarding>;

export const FIREWALL_STEP_NAMES = ['validate', 'ssh_access', 'snapshot', 'apply', 'trial', 'persist'] as const;
export type FirewallStepName = (typeof FIREWALL_STEP_NAMES)[number];

export const FirewallStepStatus = z
  .enum(['ok', 'skipped', 'confirmed', 'reverted', 'failed'])
  .describe('confirmed/reverted = trial outcome; skipped = step not run; failed = step error.');
export type FirewallStepStatus = z.infer<typeof FirewallStepStatus>;

/** Codes that refuse the request and change nothing. INVALID_INPUT and UNKNOWN_OPERATION are generic codes (raised by the dispatcher or the input parsing) and are not listed. */
export const FIREWALL_REFUSED_CODES = ['FIREWALL_TOOL_MISSING', 'FIREWALL_SSH_LOCKOUT'] as const;
export type FirewallRefusedCode = (typeof FIREWALL_REFUSED_CODES)[number];

/** Codes that change nothing because the agent is busy: transient, retry after a short delay, and not a refusal of the request. */
export const FIREWALL_BUSY_CODES = ['FIREWALL_TRIAL_BUSY'] as const;
export type FirewallBusyCode = (typeof FIREWALL_BUSY_CODES)[number];

export const FIREWALL_CONTRACT = [
  "Installs a ruleset in the agent's own chains: BOSS-INPUT and BOSS-FORWARD (filter) and BOSS-POSTROUTING (nat).",
  'The agent keeps one jump to each at rule 1 of INPUT, FORWARD and POSTROUTING, ahead of Docker and other iptables rules in the same chains. It checks every 60 seconds, only while a ruleset is applied, and moves a displaced jump back; a missing or empty agent chain is reported as a failed state.',
  'BOSS-INPUT starts with a fixed baseline that no hub rule can override: loopback, ESTABLISHED/RELATED, ICMP and ICMPv6 echo requests from any source, DHCP replies (UDP 67 to 68, IPv4 only), and IPv6 neighbour and router discovery and DHCPv6 replies (IPv6 only).',
  'BOSS-FORWARD starts with a fixed ESTABLISHED/RELATED accept. Hub rules follow the baseline, in order.',
  'A matching accept or drop is terminal. A matching pass is not: it renders as RETURN and hands the packet back to the built-in chain, so the host rules (NetBird, Docker and others) decide; put it before the rules it must take precedence over.',
  "A packet no rule matches gets the list default: drop discards it, and pass returns to the built-in chain the same way. The built-in chain's own rules and policy decide last.",
  'The two hub lists therefore do not decide every packet.',
  'A rule with no source or destination applies to IPv4 and IPv6; a rule with an IPv4 or IPv6 network applies to that family only; nat_masquerade is IPv4 only. Protocol icmp is ICMP for IPv4 and ICMPv6 for IPv6. When ip6tables is unusable, the IPv6 half is skipped and the steps say so.',
  'The protected interface is probed, not exempted. The trial proves only that the agent opens a new outbound connection to the hub over it: not inbound, routed or other-interface traffic.',
  'forwarding.ipv4 true sets net.ipv4.ip_forward=1; false leaves it as it is and never turns forwarding off. IPv6 forwarding is not managed.',
  'There is no outgoing list: the agent never changes OUTPUT.',
  'Before any change, the dry run and the apply both run the ssh_access step. It reads the live SSH sessions (established TCP connections that a root-owned sshd process holds) and evaluates a NEW TCP connection from each session peer to that port, on the interface the kernel routes the reply to that peer through (an approximation of the arrival interface), against the planned BOSS-INPUT: the fixed baseline, then incoming in order, then incoming_default, and stops at the first rule that matches. The step is ok when every session is accepted, and ok with a note when a pass rule or a pass default leaves the packet to the host rules. It is failed when any session would be dropped or when the sessions cannot be read. It is skipped when no SSH session exists. A session whose local address the host no longer holds, and that the kernel does not own either, is ignored and counted in the detail (for example 2 stale SSH sessions ignored), and the step is skipped when every session is stale. A connection is ignored as unauthenticated only when every process that owns it is a pre-login sshd process and at least one of them is the network child, sshd-auth, or a just-accepted or re-exec process: the owner is sshd-auth, or its process title ends in [net], [accepted] or [rexeced] (sshd and sshd-session). A privileged monitor (a title ending in [priv]) counts as pre-login only beside such a process; a lone privileged monitor, or a connection that only privileged monitors hold, is a live session, because after login the monitor alone holds the socket while PAM session setup runs. It is counted in the detail (for example 2 unauthenticated connections ignored) and never named; the step is skipped when every connection is stale or unauthenticated. A connection with any other owner, an owner with a post-auth title (user@pts/N or user@notty), or a title that cannot be read is a live session. A socket that is not root-owned (a non-zero uid in ss -e) is never counted as held by sshd. A session of a port sshd no longer listens on is not ignored: a new connection from its peer to each port sshd listens on now is evaluated instead; for such a moved session the check uses the local address of the session with each current sshd port; a specific ListenAddress is not modelled. The step is failed when a session is on a port that a process other than sshd holds, when a session exists and sshd listens on no port, or when a socket owner that mentions sshd cannot be read. Outbound connections that sshd holds for port forwarding are not sessions. The trial cannot catch this: it proves only an outbound hub connection, and an ESTABLISHED/RELATED accept keeps the open sessions alive until they end.',
  'The ssh_access detail names the matched rule by its 1-based position in incoming, source, port and action only. A failed detail names up to five affected session peers and ports (a failure to read the sessions names none); an ok detail names no peer, only a count per matched rule; ignored stale and unauthenticated connections are only counted, never named. A failure to read the sessions gives its reason; when a session exists and sshd listens on no port, it also gives the remedy.',
  'An apply whose ssh_access step failed is refused before the snapshot and before any write, with FIREWALL_SSH_LOCKOUT, unless allow_ssh_lockout is true (default false). With the override the apply proceeds and the ssh_access step stays failed inside a successful result; its detail says the override was used. A dry run (apply false) reports a failed ssh_access step in its normal output and never returns FIREWALL_SSH_LOCKOUT: it predicts the refusal. The boot re-apply of the confirmed ruleset and the periodic drift pass do not run this check.',
  'Errors use stable codes. INVALID_INPUT, FIREWALL_TOOL_MISSING and FIREWALL_SSH_LOCKOUT refuse the request and change nothing. FIREWALL_TRIAL_BUSY changes nothing either. FIREWALL_TRIAL_UNRESOLVED changes nothing, but reports that the restore of an earlier trial never finished: the host state is unknown or partial until the agent recovers it. FIREWALL_TRIAL_RESTORE_FAILED means the host state is unknown or partial.',
  'The agent holds one shared claim for firewall trials, applying netplan requests and periodic jump repair, so FIREWALL_TRIAL_BUSY is transient: retry after a short delay.',
  'Any other code, including OPERATION_FAILED and TIMEOUT, means the firewall state is unknown: check the firewall fields of the next registration.',
  'The dispatch timeout must exceed trial_timeout_s plus a margin that also covers the ssh_access check, which runs first and is bounded at 20 seconds: a 15 second read deadline plus up to 5 seconds for a timed-out command to be killed.',
  'The input and the step names are closed sets: a new input field or enum value needs the agents updated first, and a new step name needs the hub updated first.',
].join(' ');

export const applyFirewall = {
  input: z
    .object({
      apply: z
        .boolean()
        .default(false)
        .describe('false = validate and report only; true installs the ruleset under the trial.'),
      trial_timeout_s: z
        .number()
        .int()
        .min(30)
        .max(600)
        .default(FIREWALL_TRIAL_TIMEOUT_DEFAULT_S)
        .describe('Seconds the agent waits for a fresh hub connection before rolling the ruleset back.'),
      protected_interface: FirewallInterfaceName.describe(
        'Hub-path interface the trial probes over; probed, not exempted from the rules.',
      ),
      incoming: z
        .array(FirewallRule)
        .max(FIREWALL_MAX_RULES)
        .describe('Rules for traffic to this host, in order, after the fixed BOSS-INPUT baseline.'),
      incoming_default: FirewallDefaultAction.describe(
        'Applies to incoming traffic no rule matched; pass continues in the built-in chain.',
      ),
      routed: z
        .array(FirewallRule)
        .max(FIREWALL_MAX_RULES)
        .describe('Rules for traffic routed through this host, in order, after the fixed ESTABLISHED/RELATED accept.'),
      routed_default: FirewallDefaultAction.describe(
        'Applies to routed traffic no rule matched; pass continues in the built-in chain.',
      ),
      nat_masquerade: z.array(FirewallNatMasquerade).max(FIREWALL_MAX_NAT_RULES),
      forwarding: FirewallForwarding,
      allow_ssh_lockout: z
        .boolean()
        .default(false)
        .describe(
          'true lets an apply go on when the ssh_access step failed, that is when a live SSH session would be dropped or the sessions could not be read. Not part of the ruleset: it is left out of the digest and never persisted.',
        ),
      failure_detail_level,
    })
    .strict()
    .superRefine((input, ctx) => {
      input.incoming.forEach((rule, i) => {
        if (rule.out_interface !== undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'out_interface is not allowed in incoming rules',
            path: ['incoming', i, 'out_interface'],
          });
        }
      });
      if (!input.incoming.some((rule) => rule.action === 'accept')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'incoming must contain at least one accept rule',
          path: ['incoming'],
        });
      }
    })
    .describe(FIREWALL_CONTRACT),
  output: z.object({
    applied: z.boolean().describe('True exactly when the ruleset is installed and confirmed on the host.'),
    rule_counts: z
      .object({
        incoming: z.number().int().min(0),
        routed: z.number().int().min(0),
        nat: z.number().int().min(0),
      })
      .describe(
        'Rules in the plan per list, before family filtering (a rule may install in one family only). Zero when the apply failed or the trial reverted.',
      ),
    steps: z
      .array(
        z.object({
          step: z.enum(FIREWALL_STEP_NAMES),
          status: FirewallStepStatus,
          detail: z
            .string()
            .optional()
            .describe(
              'Human-readable note. May name chains, interfaces and tools; never secrets, rule text or host files. The ssh_access detail names the matched rule by its 1-based position in incoming, source, port and action only; a failed one names up to five affected session peers and ports (a failure to read the sessions names none), an ok one names no peer, only a count per matched rule; ignored stale and unauthenticated connections are only counted, never named. A failure to read the sessions gives its reason; when a session exists and sshd listens on no port, it also gives the remedy.',
            ),
        }),
      )
      .describe('Ordered per-step report for operator visibility.'),
  }),
} as const;

function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, sortedKeys(v)]),
  );
}

/** Compact JSON of the parsed ruleset: keys sorted recursively, no control fields, array order kept. */
export function canonicalFirewallRulesetJson(input: z.infer<typeof applyFirewall.input>): string {
  const {
    apply: _apply,
    trial_timeout_s: _timeout,
    allow_ssh_lockout: _allowSshLockout,
    failure_detail_level: _detail,
    ...ruleset
  } = input;
  return JSON.stringify(sortedKeys(ruleset));
}

export const rotateSecret = {
  // Discriminated on `secret`: ssh_keypair MUST carry both halves; every other kind MUST NOT
  // carry a public half (proto: "Empty/absent for all other kinds").
  input: z.discriminatedUnion('secret', [
    z.object({
      secret: z.literal('ssh_keypair').describe('Which static secret a setup.rotateSecret job replaces.'),
      new_value: z.string().min(1).describe('The new secret value: the private key (PEM).'),
      new_public_value: z
        .string()
        .min(1)
        .describe('Public half of the keypair rotation (authorized_keys line format).'),
      failure_detail_level,
    }),
    z.object({
      secret: z.enum(NON_KEYPAIR_SECRET_KINDS).describe('Which static secret a setup.rotateSecret job replaces.'),
      new_value: z.string().min(1).describe('The new secret value.'),
      new_public_value: z.undefined().describe('Forbidden for non-keypair kinds.'),
      failure_detail_level,
    }),
  ]),
  output: z.object({
    rotated: z
      .literal(true)
      .describe('Present and true exactly when the secret was replaced and dependent services were reloaded.'),
  }),
} as const;

// One name for a path segment, a shell word or a comma list (elastic-agent --tag): no separator, no leading dot or dash.
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const BootstrapHostVolume = z.object({
  vol_name: z.string().regex(SAFE_NAME).describe('host_volume block name, e.g. "shared".'),
  path: z
    .string()
    .regex(/^\/\S+$/)
    .describe('Absolute directory path backing the volume.'),
  read_only: z.boolean().describe('Whether Nomad mounts the volume read-only.'),
});
export type BootstrapHostVolume = z.infer<typeof BootstrapHostVolume>;

export const BootstrapCaCertificate = z.object({
  name: z.string().regex(SAFE_NAME).describe('Basename for /usr/local/share/ca-certificates/<name>.crt.'),
  pem: z
    .string()
    .regex(/^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----\s*$/)
    .describe('PEM-encoded certificate. Public material — not a secret.'),
});
export type BootstrapCaCertificate = z.infer<typeof BootstrapCaCertificate>;

/** One OpenSSH public key line: type, base64 blob, optional comment. Never a private key. */
export const SSH_PUBLIC_KEY_LINE =
  /^(?:ssh-rsa|ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)) [A-Za-z0-9+/]+={0,2}(?: [^\r\n]*)?$/;

export const BootstrapElasticAgent = z.object({
  fleet_url: z
    .string()
    .url()
    .regex(/^https:\/\/\S+$/)
    .describe('Fleet Server URL the agent enrolls with (elastic-agent install --url). Public.'),
  enrollment_token: z
    .string()
    .regex(/^\S+$/)
    .max(1024)
    .describe('SECRET. Fleet enrollment token of the agent policy, one line. Never logged or reported.'),
  policy_id: z
    .string()
    .regex(SAFE_NAME)
    .describe('Fleet agent policy the token enrolls into. Public; recorded on the host to detect a policy change.'),
  tags: z.array(z.string().regex(SAFE_NAME)).describe('Fleet agent tags, e.g. ["stg", "zone-controller"].'),
});
export type BootstrapElasticAgent = z.infer<typeof BootstrapElasticAgent>;

export const bootstrapHost = {
  input: z.object({
    zone_uuid: z.string().uuid().describe('The zone identity. The zone UUID is the identity in all new interfaces.'),
    nomad_node_pool: z.string().min(1).describe("Nomad node pool the zone controller's Nomad client joins."),
    nomad_datacenter: z.string().min(1).describe("Nomad datacenter for the zone controller's Nomad client."),
    nomad_create_from_role: z
      .string()
      .min(1)
      .describe(
        'Name of the Vault JWT role a task logs in through when its job names no role. ' +
          'Feeds create_from_role in the rendered vault {} stanza.',
      ),
    hostname: z
      .string()
      .regex(ZCTRL_HOSTNAME_PATTERN)
      .describe('Canonical bare bridge hostname; must pass the strict bridge-{zone5}-{device5} gate.'),
    vault_address: z.string().url().describe('Vault address for the rendered vault {} stanza.'),
    nomad_hosts: z.array(z.string().min(1)).min(1).describe('Nomad servers for client server_join retry_join.'),
    shared_volumes: z
      .array(BootstrapHostVolume)
      .describe('host_volume declarations to render and back with directories.'),
    ca_certificates: z
      .array(BootstrapCaCertificate)
      .describe('Root CAs to install under /usr/local/share/ca-certificates.'),
    client_meta: z
      .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string())
      .describe('Extra client meta entries rendered into the nomad.hcl meta {} block.'),
    ssh_user_ca_public_key: z
      .string()
      .regex(SSH_PUBLIC_KEY_LINE)
      .optional()
      .describe(
        "The SSH user CA public key (one line) of the hub's environment: the Vault SSH CA. Public material. " +
          'When set, the ssh-user-ca step makes sshd trust certificates of this CA for the one login account ' +
          'hydra-admin. Absent, the step reports skipped and leaves sshd as it is.',
      ),
    elastic_agent: BootstrapElasticAgent.optional().describe(
      'Fleet enrollment of the zone controller in Elastic. When set, the elastic-agent step installs the pinned ' +
        'Elastic Agent and enrolls it. Absent, the step reports skipped and changes nothing.',
    ),
    failure_detail_level,
  }),
  output: z.object({
    applied: z.literal(true).describe('Present and true exactly when every non-deferred step converged.'),
    steps: z
      .array(
        z.object({
          step: z.string().min(1).describe('Stable step name, e.g. "packages", "hostname", "nomad-service".'),
          status: z
            .enum(['changed', 'unchanged', 'deferred', 'skipped'])
            .describe(
              'deferred = the step cannot complete yet; a later re-dispatch converges it. ' +
                'skipped = the step does not apply to this host (e.g. no BMC); detail names why.',
            ),
          detail: z.string().optional().describe('Optional human-readable note. Never carries secret values.'),
        }),
      )
      .describe('Ordered per-step report for operator visibility and no-op auditing.'),
  }),
} as const;

export const operations = {
  applyFirewall,
  bootstrapHost,
  collectNetworkPath,
  collectNetworkFacts,
  deliverZoneFacts,
  deliverStaticSecrets,
  deliverNetbirdSetupKey,
  deliverNomadCerts,
  deliverZctrlTls,
  deliverNetworkConfig,
  inspectNetworkConfig,
  rotateSecret,
} as const;
