# Proto contract changelog

Wire-compatibility log for the `brokkr.agent.v1` gRPC contract (`AgentService`,
zone controller ↔ agent). External code generators and schema validators
should update in lockstep with entries here. All changes below are additive
unless marked **breaking**; `protocol_version` only bumps on breaking changes.

## 2026-12-14 — `setup.bootstrapHost` Elastic Fleet enrollment (protocol_version 1, additive)

- `SetupBootstrapHostInput` field 12 (`optional SetupElasticAgent elastic_agent`, optional on the Zod input) and the new
  message `SetupElasticAgent`: `fleet_url` (https), `enrollment_token` (SECRET, one line), `policy_id` and `tags` (no
  commas). New agents run a bootstrap step `elastic-agent` that installs Elastic Agent and enrolls it in Fleet. Absent,
  the step reports `skipped`. `elastic_agent.enrollment_token` is a secret input field, so failure text never carries
  it. Older agents ignore the field.

## 2026-12-09 — `setup.bootstrapHost` SSH user CA key (protocol_version 1, additive)

- `SetupBootstrapHostInput` field 11 (`optional string ssh_user_ca_public_key`, optional on the Zod input): the Vault
  SSH CA public key of the hub's environment, one OpenSSH key line. New agents run a bootstrap step `ssh-user-ca` that
  makes sshd trust certificates of this CA for the one account `hydra-admin` and refuses root, passwords, plain keys
  and all forwarding. Absent, the step reports `skipped` and leaves sshd as it is. Older agents ignore the field.

## 2026-12-06 — `nomad_create_from_role` is one role name for each zone (protocol_version 1, no wire change)

- `SetupDeliverZoneFactsInput` field 4 and `SetupBootstrapHostInput` field 4 (`nomad_create_from_role`): comment only.
  The hub sends the constant `zctrl`, the Vault JWT role that a task logs in through when its job names no role. The
  value is no longer the AppRole `role_id` of the zone record. Field numbers and types do not change, and an agent
  accepts any non-empty value as before.

## 2026-11-25 — `setup.deliverZctrlTls` (protocol_version 1, additive)

- New `setup.deliverZctrlTls` operation (`SetupDeliverZctrlTlsInput`/`SetupDeliverZctrlTlsOutput`): the hub delivers
  the zone controller nginx TLS certificate as files over the agent channel instead of nginx fetching it from Vault.
  Input fields: `certificate` (leaf PEM, whose only name is `brokkr.lan`), `private_key` (SECRET), `ca_chain`
  (repeated PEM, leaf-issuer first: the hub intermediate, then up to the Brokkr Root), `expires_at` and, like every
  setup input, `failure_detail_level` (field 15). `private_key` is a secret input field, so failure text never carries
  it. Output: `applied`. The agent never logs the key and reloads nothing; changing the nginx job to read the files is a
  separate step. An agent that does not know the operation answers `UNKNOWN_OPERATION`; the hub's connect bundle
  reports a failed `setup.deliverZctrlTls` card and still delivers the rest, and on-demand dispatch returns the error.
  After an `UNKNOWN_OPERATION` the connect step skips the operation for one hour (per hub process; an explicit
  dispatch ignores it and a delivery that works clears it), so an old agent that reconnects often does not get a new
  certificate and issuance row per reconnect.
- On-disk layout (the agent installs the pair as one unit). It writes `server.key` (mode 0600) and `server.crt` (leaf,
  then `ca_chain`) into a new directory `/etc/brokkr-bridge/tls/versions/<id>`, then swaps the `current` symlink to it
  in one atomic step. The stable paths `/etc/brokkr-bridge/tls/server.crt` and `server.key` are relative symlinks to
  `current/server.crt` and `current/server.key`. The agent keeps the new and the previous version, and runs deliveries
  one at a time. A first-build regular file at a stable path is replaced by its symlink once.
- **Consumer note.** Mount the TLS directory, not the individual files: a bind mount of one file pins that file's
  inode and never sees the swap. Each open of `server.crt` or `server.key` resolves the symlinks on its own, so two
  separate opens can straddle a swap and give a new key with the old certificate. Resolve `current` once (read the
  link, then open both files in that version directory), or reload only after the delivery has returned, and validate
  that the certificate and key match (for example `nginx -t`) before the reload takes effect.

## 2026-11-25 — server CA chain for hub-root Nomad certificates (protocol_version 1, additive)

- `SetupDeliverNomadCertsInput` field 5 (`repeated string server_ca_chain`, optional on the Zod input): the CA chain
  that signed the Nomad servers. The hub sets it when it signs the client certificate with its own dedicated root,
  which the servers are not signed by. A new agent writes it as `chain.pem` (the Nomad `ca_file`, what the client
  verifies servers against) and writes only the `ca_chain` entries that are not in it after the leaf in
  `fullchain.pem` (the hub root, what the client presents). Absent, `ca_chain` is both files, as before.
- Older agents ignore the field and write `ca_chain` to both files, so the hub also lists the server chain in
  `ca_chain` after the hub root. Their `fullchain.pem` then carries extra certificates, which a Go TLS client
  ignores. Their `ca_file` also holds the hub root, and the agent's Nomad client `tls {}` block does not set
  `verify_server_hostname`, so an old agent accepts any hub-signed leaf as a Nomad server (the name constraints do not
  apply to a client that does not check the server name). This matches what Vault-issued leaves already allow, because
  they chain to the CA the agent already trusts, and it ends when the agent is upgraded: a new agent's `ca_file` holds
  only the server chain. Vault-issued certificates carry no `server_ca_chain`.

## 2026-11-18 — hosts_entries documents boot-domain lines (comment-only, no wire change)

- `hosts_entries` documents boot-domain lines
  (`127.0.0.1 boot.example.test alias.example.test`) next to zone-peer lines
  (`10.0.0.5 peer-name`); the field, its grammar and "may be empty" are unchanged.

## 2026-11-12 — zone controller rename: no proto identifier changes (protocol_version 1)

- The product concept formerly called "bridge" is now the zone controller in the
  TypeScript packages. **No identifier in this contract changes**: the
  `BridgeEndpoint` message and the `bridge_id` / `bridges` fields keep their
  names and their field numbers. A provisioned device compiles against these
  names, so the rename stops at the TypeScript boundary.
- `protocol_version` stays at `1`. The wire bytes are unchanged; the binary
  encoding of the endpoint, session-accepted and topology-update messages is
  pinned by a test in `packages/zctrl-agent-protocol`.

Keep the Zod envelopes in `packages/zctrl-agent-protocol` in sync — the
`proto-zod-drift` test enforces message-name parity for every operation and
field-set parity for the hand-listed messages (storage/deploy disk options and
the `setup.*` inputs, outputs and their sub-messages); other fields and
envelope messages (e.g. `WorkRequest`) are mirrored by hand.

## 2026-11-16 — firewall ruleset delivery (protocol_version 1, additive)

- `AgentRegistration` fields 11-13: the agent reports what it knows about firewall enforcement on
  every connect. `firewall_state` (`FirewallState`) is the latest state the agent knows: the boot
  re-apply of its last confirmed ruleset sets it, and a later `setup.applyFirewall` updates it. It is
  `NONE` (no ruleset was ever confirmed), `APPLIED` (the last confirmed ruleset was applied) or
  `FAILED`. `firewall_failure` (`FirewallFailure`) says why for `FAILED`: `APPLY_FAILED` (applying
  failed, or the agent later found its chains missing or empty; live rules may be partial or absent),
  `INPUT_UNUSABLE` (the persisted ruleset is unreadable, corrupt or invalid, and nothing was applied)
  or `RESTORE_FAILED` (an interrupted trial could not be restored, so the host state is unknown).
  `firewall_ruleset_digest` (string) is the sha256 (64 lowercase hex characters) of the UTF-8 bytes of
  the canonical JSON of the last confirmed ruleset, set for `APPLIED` and for `FAILED` when that ruleset could be read; next to
  `FAILED` it names the ruleset the host should enforce, not one it enforces. Unset fields mean the
  agent does not track it (device agents, older builds). A hub that does not read them ignores them.
  The canonical JSON is compact (no whitespace) JSON of the `setup.applyFirewall` input after schema
  defaults, keys sorted recursively, absent optional fields omitted, array order preserved, without
  `apply`, `trial_timeout_s`, `allow_ssh_lockout` and `failure_detail_level`. `@repo/zctrl-agent-protocol` exports `canonicalFirewallRulesetJson`, with
  golden vectors (canonical bytes and sha256) in its tests.

- New `setup.applyFirewall` operation (`SetupApplyFirewallInput`/`SetupApplyFirewallOutput`): the hub
  sends a typed ruleset and the agent installs it in agent-owned iptables chains under a snapshot +
  automatic-rollback trial. Rules are typed fields, never shell text.
- Placement: the agent owns `BOSS-INPUT`, `BOSS-FORWARD` (filter) and `BOSS-POSTROUTING` (nat) and
  keeps one jump to each at rule 1 of `INPUT`, `FORWARD` and `POSTROUTING`, ahead of Docker and other
  iptables rules in the same chains. It checks every 60 seconds, only while a ruleset is applied, and
  moves a displaced jump back. A missing or empty agent chain is reported as a failed state
  (`APPLY_FAILED`) with an error log line.
- Fixed baseline, ahead of the hub rules and not overridable: `BOSS-INPUT` accepts loopback,
  ESTABLISHED/RELATED, ICMP and ICMPv6 echo requests from any source, DHCP replies (UDP 67 to 68, IPv4
  only), and IPv6 neighbour and router discovery and DHCPv6 replies (IPv6 only). `BOSS-FORWARD` accepts ESTABLISHED/RELATED.
- Traversal: hub rules follow the baseline, in order. A matching `accept` or `drop` is terminal. A
  matching `pass` is not: it renders as `RETURN` and hands the packet back to the built-in chain, so
  the host rules (NetBird, Docker and others) decide; put it before the rules it must take precedence
  over. A packet no rule matches gets the list default: `drop` discards it, and `pass` returns to the
  built-in chain the same way. The built-in chain's own rules and policy decide last. The two hub
  lists do not decide every packet.
- Families: a rule with no `source` or `destination` applies to IPv4 and IPv6; a rule with an IPv4 or
  IPv6 network applies to that family only; `nat_masquerade` is IPv4 only. Protocol `icmp` is ICMP for
  IPv4 and ICMPv6 for IPv6. When ip6tables is unusable the IPv6 half is skipped and the steps say so.
- The `protected_interface` is probed, not exempted from the rules. The trial proves only that the
  agent opens a new outbound connection to the hub over it, not that inbound, routed or
  other-interface traffic works.
- SSH access check: before any change, the dry run and the apply both run a new `ssh_access` step.
  It reads the live SSH sessions (established TCP connections that a root-owned sshd process holds)
  and evaluates a NEW TCP connection from each session peer to that port, on the interface the
  kernel routes the reply to that peer through (an approximation of the arrival interface), against
  the planned `BOSS-INPUT`: the fixed baseline, then `incoming` in order, then `incoming_default`,
  and stops at the first rule that matches. The step is `ok` when every session is accepted, and
  `ok` with a note when a `pass` rule or a `pass` default leaves the packet to the host rules. It is
  `failed` when any session would be dropped or when the sessions cannot be read. It is `skipped`
  when no SSH session exists. A session whose local address the host no longer holds, and that the
  kernel does not own either, is ignored and counted in the detail (for example
  `2 stale SSH sessions ignored`), and the step is `skipped` when every session is stale. A
  connection is ignored as unauthenticated only when every process that owns it is a pre-login sshd
  process and at least one of them is the network child, `sshd-auth`, or a just-accepted or re-exec
  process: the owner is `sshd-auth`, or its process title ends in `[net]`, `[accepted]` or
  `[rexeced]` (`sshd` and `sshd-session`). A privileged monitor (a title ending in `[priv]`) counts
  as pre-login only beside such a process; a lone privileged monitor, or a connection that only
  privileged monitors hold, is a live session, because after login the monitor alone holds the
  socket while PAM session setup runs. It is
  counted in the detail (for example `2 unauthenticated connections ignored`) and never named; the
  step is `skipped` when every connection is stale or unauthenticated. A connection with any other
  owner, an owner with a post-auth title (`user@pts/N` or `user@notty`), or a title that cannot be
  read is a live session. A socket that is not root-owned (a non-zero uid in `ss -e`) is never
  counted as held by sshd. A session of a port sshd no longer listens on is not ignored: a new connection from its peer
  to each port sshd listens on now is evaluated instead; for such a moved session the check uses the
  local address of the session with each current sshd port; a specific ListenAddress is not
  modelled. The step is `failed` when a session is on a port that a process other than sshd holds,
  when a session exists and sshd listens on no port, or when a socket owner that mentions sshd
  cannot be read. Outbound connections that sshd holds for port forwarding are not sessions. The
  trial cannot catch this: it proves only an outbound hub connection, and an `ESTABLISHED/RELATED`
  accept keeps the open sessions alive until they end.
- The `ssh_access` detail names the matched rule by its 1-based position in `incoming`, source, port
  and action only. A failed detail names up to five affected session peers and ports (a failure to
  read the sessions names none); an `ok` detail names no peer, only a count per matched rule;
  ignored stale and unauthenticated connections are only counted, never named. A failure to read the
  sessions gives its reason; when a session exists and sshd listens on no port, it also gives the
  remedy.
- New input `allow_ssh_lockout` (`SetupApplyFirewallInput` field 10, bool, default false). An apply
  whose `ssh_access` step failed is refused before the snapshot and before any write, with the
  stable code `FIREWALL_SSH_LOCKOUT`, unless `allow_ssh_lockout` is true. With the override the
  apply proceeds and the `ssh_access` step stays `failed` inside a successful result; its detail
  says the override was used. A dry run (`apply` false) reports a failed `ssh_access` step in its
  normal output and never returns `FIREWALL_SSH_LOCKOUT`: it predicts the refusal. The override is a
  per-request choice, not part of the ruleset: the digest leaves it out and the agent never persists
  it. The boot re-apply of the confirmed ruleset and the periodic drift pass do not run the check.
  Rollout: this is a new input field and a new step name, so the agents must be updated before a hub
  sends `allow_ssh_lockout`, and the hub before an agent can return `ssh_access` or
  `FIREWALL_SSH_LOCKOUT`.
- Errors are stable codes. `INVALID_INPUT`, `FIREWALL_TOOL_MISSING` and `FIREWALL_SSH_LOCKOUT`
  refuse the request and change nothing. `FIREWALL_TRIAL_BUSY` changes nothing either.
  `FIREWALL_TRIAL_UNRESOLVED` changes nothing, but reports that the restore of an earlier trial
  never finished: the host state is unknown or partial until the agent recovers it.
  `FIREWALL_TRIAL_RESTORE_FAILED` means the host state is unknown or partial. The agent holds one
  shared claim for firewall trials, applying netplan requests and periodic jump repair, so
  `FIREWALL_TRIAL_BUSY` is transient: retry after a short delay. Any other code, including
  `OPERATION_FAILED` and `TIMEOUT`, means the firewall state is unknown: check `AgentRegistration`
  fields 11-13 at the next registration. The dispatch timeout must exceed `trial_timeout_s` plus a
  margin that also covers the `ssh_access` check, which runs first and is bounded at 20 seconds: a
  15 second read deadline plus up to 5 seconds for a timed-out command to be killed. A step `detail`
  may name chains, interfaces and tools, never secrets, rule text or host files; the `ssh_access`
  detail is described above. `rule_counts` counts plan entries before family filtering and is zero
  when the apply failed or the trial reverted.
- Rollout: the input and the step names are closed sets. A new input field or enum value needs the
  agents updated first, and a new step name needs the hub updated first.
- A rule's `action` is `accept | drop | pass` (`SetupFirewallAction`;
  `SETUP_FIREWALL_ACTION_PASS = 3`). `accept` and `drop` are terminal; `pass` is `RETURN`, not
  terminal. A list default (`incoming_default`, `routed_default`) is `pass | drop`
  (`SetupFirewallDefaultAction`): `pass` returns to the built-in chain (iptables `RETURN`), `drop`
  discards. There is no default accept.
- Input: `incoming` and `routed` rule lists (at most 512 each) with a default action each,
  `nat_masquerade` (at most 16 IPv4 sources), `forwarding` (only `ipv4`: `true` sets
  `net.ipv4.ip_forward=1`, `false` leaves it alone; the agent never reads or writes an IPv6
  forwarding sysctl, and field 2 and the name `ipv6` are reserved), `protected_interface` (the interface the
  trial probes over), `apply` (default false) and `trial_timeout_s` (30..600, default 120). There is
  no outgoing list: the agent never changes OUTPUT.
- A `nat_masquerade` entry may carry `exclude_destination` (field 3, optional IPv4 CIDR with a
  canonical prefix, same family as `source`): traffic whose destination is in it is not masqueraded
  (rendered as `! -d`). Omitted means no exclusion.
- A CIDR prefix with a leading zero (`/08`, `/032`) fails validation on both sides, because iptables
  may read it as octal.
- `ports` is absent (every port) or a list of 1 to 16 entries; an empty list is rejected, because it
  would read as every port.
- Both sides refuse a plan whose `incoming` list has no `accept` rule (`pass` rules do not count), a rule with `ports` on a
  protocol other than tcp or udp, mixed IP families in `source` and `destination`, and
  `out_interface` in an `incoming` rule.
- Output: `applied`, `rule_counts` and ordered `steps` (`validate`, `ssh_access`, `snapshot`, `apply`,
  `trial`, `persist`). An older agent returns `UNKNOWN_OPERATION`.
- New messages `SetupFirewall*` and enums `SetupFirewallAction`, `SetupFirewallDefaultAction`,
  `SetupFirewallProtocol`, `SetupFirewallStepStatusKind`, `FirewallState` and `FirewallFailure`;
  `SetupFirewallPortSpec` carries a port as a bare number and a range as `{from, to}` on the JSON wire.
- `setup.deliverNetworkConfig` (behaviour, no wire change): an applying request, single-file or
  two-stage, takes the same shared claim as firewall trials and jump repair. It fails with
  `NETWORK_TRIAL_BUSY` while another holder has the claim (transient: retry after a short delay) and with
  `NETWORK_TRIAL_UNRESOLVED` while an earlier trial has not finished restoring. A trial that cannot
  restore fails once with `NETPLAN_TRIAL_RESTORE_FAILED` (network state unknown or partial); the agent
  retries the restore at its next start and sends no second response for that job.

## 2026-11-18 — agent reports its network interfaces (protocol_version 1, additive)

- New read-only `setup.collectNetworkFacts` operation (`SetupCollectNetworkFactsInput`/
  `SetupCollectNetworkFactsOutput`). The input carries only the failure detail level (field 15, as on every
  setup input). The output lists each interface
  (`name`, `mac`, `mtu`, `oper_state`, `kind`, `master`, `bond`, `vlan`, `addresses`) and the
  host's default routes (`gateway`, `interface`, `family`, `metric`, `protocol`). The agent runs
  `ip -j` reads and reads DHCP lease files under `/run/systemd/netif/leases/`; it writes nothing.
  Loopback, host-only virtual links (container, overlay) and kernel fallback or tunnel links are
  not reported.
- `mac` is the permanent hardware address of a physical NIC (a bond member reports its own, not
  the bond's); it is unset for bond, VLAN, bridge, tunnel and other logical links.
  `mac` and `master` are proto3 `optional`: an unset value decodes to an absent field, and the Zod
  schema accepts it as absent or null.
- An address carries `origin` (`SetupIpAddressOrigin`: `static`, `dhcp4`, `autoconf`,
  `unknown_dynamic`, `floating`; lowercase on the JSON wire). `floating` is an address the agent
  recognizes as managed at runtime, for example a VRRP virtual IP added by the host's VRRP service;
  runtime addresses that carry no marker are classified by the other rules. A consumer must render only
  `static` addresses as configuration; `floating` is never rendered. `autoconf` is detected by the
  `mngtmpaddr`, `temporary` and `stable-privacy` address flags; a `kernel_ra` address protocol also
  counts, but only newer iproute2 reports it.
- A default route carries `protocol` (the iproute2 protocol name, never empty; a route with no
  protocol key in `ip` output is `boot`). A consumer must not recreate `dhcp` or `ra` routes as
  static. An ECMP default route is one entry per next hop.
- DHCPv4 with no lease file: an IPv4 address without the `dynamic` flag on an interface that carries
  a DHCP default route is `unknown_dynamic`, not `static`. A static address on such an interface is
  reported `unknown_dynamic` too, so a consumer never pins a DHCP address as static.
  An interface carrying a `dhcp` default route should be rendered with DHCP enabled.
- DHCPv6 has no lease file and no origin of its own: an IPv6 `/128` address with `noprefixroute` and
  no autoconf flag is `unknown_dynamic`, since networkd adds DHCPv6 addresses that way.
- `bond.members`, `master` and `vlan.parent` only name reported interfaces; `vlan` is present
  when the VLAN id and parent are available. A VLAN id outside 1-4094 (such as the
  priority tag 0) is `kind` `other` with no `vlan`.
- `mtu` is 0 when the kernel reported none. `master` may name a VRF or other reported master, not
  only a bond or bridge.
- Failures: `NETWORK_FACTS_COMMAND_FAILED` when a required `ip` read exits non-zero, times out or
  cannot start; `NETWORK_FACTS_PARSE_FAILED` when an `ip` read returns output that is not the
  expected JSON list. A failed IPv6 route read is not an error: the output has no IPv6 routes.
- New enums `SetupNetworkInterfaceKind`, `SetupIpFamily` and `SetupIpAddressOrigin` (lowercase on
  the JSON wire). Old agents return `UNKNOWN_OPERATION`.

## 2026-11-13 — agent reports a connected NetBird peer (protocol_version 1, additive)

- `AgentRegistration` field 10 (`optional bool netbird_connected`): the bridge agent states whether
  its NetBird daemon reports `Management: Connected`. `true` makes the hub skip the NetBird job of
  the setup bundle and mint no setup key. An agent that omits it (device agents, older builds, a
  probe that failed or timed out) gets a key on every setup bundle, as before.

## 2026-11-13 — NetBird setup key leaves setup.rotateSecret (protocol_version 1, **breaking**)

- **Breaking:** `SetupSecretKind.SETUP_SECRET_KIND_NETBIRD_SETUP_KEY` (value 4) is removed; the
  number and name are reserved. A NetBird setup key is no standing secret: it is spent at
  enrollment and the agent clears it from `secrets.env` once the peer is connected, so a rotation
  wrote a key that nothing used. A new key goes to a bridge with `setup.deliverNetbirdSetupKey`,
  which enrolls the bridge when it is not connected. A `setup.rotateSecret` with
  `secret = "netbird_setup_key"` now fails schema validation on both sides. Roll the hub and the
  agent out together (a new hub never sends it; an old hub's rotation fails on a new agent).

## 2026-11-11 — read-only netplan inspection (protocol_version 1, additive)

- New `setup.inspectNetworkConfig` operation (`SetupInspectNetworkConfigInput`/
  `SetupInspectNetworkConfigOutput`): the hub can finally learn what netplan
  config a zone controller actually holds. It reports, per file, only a sha256 and a
  byte length — never the content — so a receipt cannot leak a config, and a
  boolean `matches` per file pair so the hub need not recompute the
  comparison. `SetupNetplanFileDigest`, `SetupNetplanFilePair` and
  `SetupNetplanTrialState` are the reusable sub-messages. A missing file is
  `present = false`, not an error: a zone controller that never had a config installed
  is a normal state. `pending_trial` mirrors the confirm-or-revert marker
  (`open`, `kind`, `deadline`, `target_path`) so the hub can refuse an apply
  or fan-out while a trial may still revert the host, and
  `unmanaged_netplan_files` lists other `/etc/netplan/*.yaml` basenames so a
  stale legacy file is visible before an apply. The operation writes nothing.
  Old agents return `UNKNOWN_OPERATION`. Zod counterpart lives in
  `@repo/zctrl-agent-protocol` with message-name and field-parity drift
  coverage, including the three sub-messages.

## 2026-11-10 — operator-selectable failure detail for setup jobs (protocol_version 1, additive)

- New enum `SetupFailureDetailLevel` (`SUMMARY` 1, `STDERR` 2, `JOURNAL` 3;
  JSON wire: `"summary"` | `"stderr"` | `"journal"`). Every `Setup*Input`
  gains `optional SetupFailureDetailLevel failure_detail_level = 15`: how much
  host text a failure of that job may return to the hub.
  - `summary`: the error line plus the last non-empty stderr line.
  - `stderr`: plus the bounded stderr tail of the failed command.
  - `journal`: plus a scrubbed excerpt (about 8 KiB) of the journal of the
    systemd unit tied to the failed step. Units come from a fixed allowlist in
    the agent; the hub sends only the enum, never a unit name or a command.
- `SetupInspectNetworkConfigInput` (added by the read-only netplan inspection above) carries the
  same field 15, so it is no longer an empty message.
- Compatibility: absent or `UNSPECIFIED` means `STDERR`. An old agent strips
  the unknown JSON key and keeps its current behaviour; a new agent that gets
  no field collects at `stderr`.
- `OperationError.details_json` for a failed setup job now follows one shape
  (all keys optional): `level`, `step`, `summary`, `stderr`, `exit_code`,
  `journal_unit`, `journal`. The agent scrubs every string before transport
  (payload secrets by exact match, PEM blocks, bearer/authorization headers,
  secret-named pairs and flags, Vault/NetBird token shapes, long hex/base64
  blobs). Consumers must keep tolerating the older `{ stderr, exit_code, cause }`.

## 2026-11-09 — deliverNetworkConfig applied is a real boolean (protocol_version 1, additive)

- `SetupDeliverNetworkConfigOutput.applied` (field 1, wire form unchanged)
  reports `false` on a stage-only run (`apply = false`) and when stage B
  reverted; `true` only when the installed netplan is the delivered config
  (`install_netplan` converged, or stage B confirmed/unchanged). Rejected
  payloads and apply errors still surface as `OperationError`.
- Zod counterpart: `setup.deliverNetworkConfig` widens `z.literal(true)` to
  `z.boolean()`. Receipts from older agents (`applied: true`) keep validating.
- **Rollout: the hub before the agents.** The hub is what parses receipts, so
  it is the side that decides whether `applied: false` is accepted. An old hub
  rejects a new agent's stage-only receipt — sent in every on-connect setup
  bundle — as `OUTPUT_VALIDATION`, aborting that bundle, so the remaining
  deliveries never run and the device is not promoted. New hub + old agent is
  unaffected (old agents only ever send `applied: true`).

## 2026-11-07 — two-stage network config delivery (protocol_version 1, additive)

- New `setup.collectNetworkPath` operation (`SetupCollectNetworkPathInput`/
  `SetupCollectNetworkPathOutput`): the hub asks which interface carries the
  agent's traffic to the hub (`hub_address` in; `interface`, `via`,
  `source_address` out). The hub stores the answer and carves that interface
  out of later netplan renders. Old agents return `UNKNOWN_OPERATION`; a hub
  that gets that falls back to single-file delivery.
- `SetupDeliverNetworkConfigInput` gains three fields: `protected_netplan_yaml`
  (4, file B: the protected interface and its dependents; empty keeps the
  single-file semantics), `trial_timeout_s` (5, default 120) and
  `protected_interface` (6). Old agents ignore the unknown fields and apply
  `netplan_yaml` alone, so a hub must send the full render in `netplan_yaml`
  unless the agent is known to speak the two-stage form.
- `SetupNetworkConfigStepStatusKind` gains `PENDING` (3), `CONFIRMED` (4),
  `REVERTED` (5) and `UNKNOWN` (6); `SetupNetworkConfigStep.step` gains the
  names `stage_a` and `stage_b`. `detail` conventions per status are
  documented on the message (never payload content).

## 2026-11-06 — retire AppRole credential delivery (protocol_version 1, **breaking**)

- **Breaking:** `setup.deliverVaultCredentials` (`SetupDeliverVaultCredentialsInput`/`Output`) is
  removed. Hub-proxied issuance left the delivered AppRole file with no reader on the host; an old
  hub dispatching it to a new agent gets `UNKNOWN_OPERATION`. Roll the hub and agent out together
  (new hub + old agent is safe — the old agent simply never receives the job again).
- **Breaking:** `SetupSecretKind.SETUP_SECRET_KIND_VAULT_SECRET_ID` (value 5) is removed; the
  number and name are reserved. A `setup.rotateSecret` with `secret = "vault_secret_id"` now fails
  schema validation on both sides.
- The zone record's AppRole pair (`role_id` / `secret_id`) is unchanged: `nomad_create_from_role`
  in `SetupDeliverZoneFactsInput` / `SetupBootstrapHostInput` still carries the `role_id` because
  the per-zone JWT role is named after it. Only the on-host delivery of the pair retires.

## 2026-11-06 — bootstrap step "skipped" outcome (protocol_version 1, additive)

- `SetupBootstrapStepStatusKind` gains `SETUP_BOOTSTRAP_STEP_STATUS_KIND_SKIPPED = 4`
  (JSON wire `"skipped"`): the step does not apply to this host and `detail` names
  why. First user is the `bmc-credentials` bootstrap step on hosts without an
  in-band BMC (containers, VMs, boards with no IPMI stack).

## 2026-11-06 — agent reports Nomad mTLS material presence (protocol_version 1, additive)

- `AgentRegistration` field 9 (`optional bool nomad_certs_present`): the agent states whether the
  on-host files `setup.deliverNomadCerts` writes are present. Presence-aware: an agent that omits it
  (device agents, older builds) gets the server's ledger-only reuse behaviour; `false` makes the
  server issue fresh material even when its ledger says the bridge was served recently.

## 2026-11-04 — interactive console stream (protocol_version 1, additive)

- New `AgentService.ConsoleStream(stream ConsoleFrameEnvelope) returns (stream ConsoleFrameEnvelope)`:
  the first agent-initiated bidirectional RPC. It carries one interactive shell session; the
  envelope's single `bytes frame` field is opaque at the gRPC layer and framed by the console
  protocol package (HELLO/DATA/RESIZE/ACK/CLOSE). Authenticated by the same bearer-token
  interceptor as every other RPC. Old agents never call it; old hubs return UNIMPLEMENTED.
- New `console.open` / `console.close` operations (`ConsoleOpenInput`/`Output`,
  `ConsoleCloseInput`/`Output` in `operations/console.proto`) plus the `ConsoleProfile` enum.
  `console.open` spawns the PTY and returns immediately; the session then rides `ConsoleStream`.

## 2026-11-03 — hub-proxied Nomad mTLS issuance (protocol_version 1, **breaking**)

- **Breaking:** `setup.ensureVaultSession` (`SetupEnsureVaultSessionInput`/`Output`) is removed.
  An old hub dispatching it to a new agent gets `UNKNOWN_OPERATION`; roll the hub and agent
  out together (new hub + old agent is safe — the old agent's local renewal timer continues).
  `setup.deliverNomadCerts` is the replacement.
- New `setup.deliverNomadCerts` operation (`SetupDeliverNomadCertsInput`/`SetupDeliverNomadCertsOutput`):
  four payload fields (`certificate`, `private_key`, `ca_chain`, `expires_at`), hub-issued Nomad mTLS
  material delivered as JSON over the existing `WorkRequest` envelope.
- `SetupDeliverZoneFactsInput` field 5 (`vault_addr`) is reserved; wire format stays four-field
  compatible in both directions (retired alongside the agent-side issuance path).

## 2026-10-28 — GPU validation through gpuval (protocol_version 1, **breaking**)

- New `benchmark.runGpuval` operation (`BenchmarkRunGpuvalInput`/
  `BenchmarkRunGpuvalOutput` in `operations/benchmark.proto`): the agent runs
  the pinned `gpuval-runner` image once and returns its `report.json`, checked
  against the `gpuval.report/v1` schema, as JSON-encoded `bytes`.
- **Breaking:** `benchmark.runBenchmarks` (gpu-burn + NCCL),
  `benchmark.runInferenceBenchmarks` and the `BenchmarkType` enum are removed;
  gpuval runs those tests now. A bridge that dispatches them to a new agent gets
  `UNKNOWN_OPERATION`, so roll the agent and the bridge out together.
- New `storage.prepareScratch` operation (`StoragePrepareScratchInput`/
  `StoragePrepareScratchOutput`, `StorageScratchDiskId` in
  `operations/storage.proto`): puts Docker's storage and `/models` on an
  allowlisted local NVMe disk labelled `brokkr-scr`.

## 2026-10-22 — setup.deliverNetworkConfig (protocol_version 1, additive)

- New operation `setup.deliverNetworkConfig`:
  `SetupDeliverNetworkConfigInput` carries the hub-rendered netplan YAML,
  the zone-peer `/etc/hosts` lines, and an `apply` flag (false = stage the
  render for the host-manager flip only; true = install to `/etc/netplan`
  gated by `netplan generate`). `SetupDeliverNetworkConfigOutput` reports
  `applied` plus an ordered per-step changed/unchanged report
  (`SetupNetworkConfigStep` / `SetupNetworkConfigStepStatusKind`).
- Zod counterpart registered in `@repo/zctrl-agent-protocol`
  (`setup.deliverNetworkConfig`) with field-parity drift coverage.

## 2026-09-12 — agent bootstrap mode (protocol_version 1, additive)

- New `setup.bootstrapHost` operation (`SetupBootstrapHostInput`/
  `SetupBootstrapHostOutput` in `operations/setup.proto`) plus the
  `SetupHostVolume`, `SetupCaCertificate`, and `SetupBootstrapStepStatus`
  sub-messages: the agent takes a bare Ubuntu host to a configured Nomad
  client (pinned package installs, host prep, full nomad.hcl render when
  no config exists). Dispatched first in the setup bundle; idempotent
  with per-step changed/unchanged/deferred reporting.
- Zod counterpart registered in `@repo/zctrl-agent-protocol`
  (`setup.bootstrapHost`), including the strict bare
  `bridge-{zone-uuid last 5}-{device-uuid last 5}` hostname gate at parse
  time (2026-10 naming decision; the env-suffixed FQDN form is retired).
  > > > > > > > origin/master

## 2026-08-11 — bridge-bootstrap setup jobs (protocol_version 1, additive)

- New message-only file `operations/setup.proto` with the `setup.*`
  operation payloads for the DEB replacement: `SetupDeliverZoneFacts`,
  `SetupDeliverStaticSecrets`, `SetupDeliverNetbirdSetupKey`,
  `SetupDeliverVaultCredentials`, `SetupRotateSecret` (each with
  `Input`/`Output` pairs) plus the `SetupSecretKind` enum.
- Payloads ride as JSON-encoded `bytes` in the existing `WorkRequest`
  envelope like every other operation; no `AgentService` change.
- Zod counterparts registered in `@repo/zctrl-agent-protocol`
  (`setup.deliverZoneFacts`, …); agent handlers are Phase-4 stubs that
  fail closed with `OPERATION_FAILED`.

## 2026-10-01 — stack.runStep operation (protocol_version 1, additive)

- New operation `stack.runStep` (`operations/stack.proto`:
  `StackRunStepInput` / `StackRunStepOutput`): runs a hub-authored bash stack
  step in the mounted target root (`chroot`) or on the brokkr-live root
  (`live`). Agents answer `STACKS_DISABLED` unless `agent.yaml` sets
  `stacks.enabled: true`. No envelope or `AgentService` change.

## 2026-07-17 — agent tracing (protocol_version 1, additive)

- New RPC `AgentService.ReportTraces(TraceBatch) returns (ReportTracesAck)`:
  agent ships a pre-serialized OTLP `ExportTraceServiceRequest`; the bridge
  relays the bytes to its own OTLP endpoint. Best-effort — bridges without
  telemetry drop and ack; old bridges return `UNIMPLEMENTED`, which agents
  treat as a silent drop.
- New messages `TraceBatch { device_id = 1; otlp_traces = 2 }` and
  `ReportTracesAck {}`.
- `WorkRequest` gains W3C trace context: `traceparent = 7`, `tracestate = 8`
  (empty when the dispatching bridge runs with telemetry disabled; agents that
  don't understand tracing ignore both). Mirrored as optional fields on the
  Zod `WorkRequest` envelope.

## Baseline — protocol_version 1

`AgentService` as ported from the Python bridge-api: `OpenSession` (server
stream), `ReportResult`, `ReportProgress`, `ReportPartialResult`,
`FetchBundle` (server stream), `ReportLogs`, `RenewToken`, `PhoneHome`.
Operation payloads ride as JSON-encoded `bytes` validated against
`@repo/zctrl-agent-protocol`.
