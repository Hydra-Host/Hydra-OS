"""Verify (and optionally heal) the applied fleet's live state against its manifest.

Three layers, split so the classifier is fixture-testable with zero I/O:
- :func:`collect_live_state` — live probes (domstate, ipmi_sim/sushy, loopback aliases, reject
  routes, socket_vmnet, tagged domains, bootptab, the Linux data-plane bridge and its NAT rules) plus
  the bindings the host's other registered stacks own and this slot's host-state ledger, sudo-free but
  for the Linux NAT probes under ``sudo -n``. I/O only, no classification.
- :func:`build_verify_report` — pure: maps a manifest + a :class:`LiveState` to findings.
- :func:`heal_findings` — repairs healable findings for the *applied* topology; it is not apply,
  so it refuses when the desired fleet has drifted for a finding's node (that needs a rebuild).

Bare-metal boxes classify in :mod:`local.verify_baremetal` — same collect/classify split, no heal
layer (every bare-metal cause is off-box). A plane runs when its roster (``manifest.nodes`` /
``manifest.bm_nodes``) is populated, never on ``mode``, so a manifest carrying both gets both.

Fleet primitives resolve via function-body ``from local.fleet import X`` — the apply_exec seam:
avoids the import cycle and keeps ``local.fleet`` the monkeypatch surface."""

from __future__ import annotations

import ipaddress
import json
import os
import re
from collections.abc import Sequence
from dataclasses import dataclass, field
from enum import StrEnum
from pathlib import Path
from typing import TYPE_CHECKING

from pydantic import BaseModel, ConfigDict
from pydantic.alias_generators import to_camel

from local import applied, host_ledger
from local.applied import AppliedManifest
from local.apply_exec import _redefine_and_restart
from local.config import StateSettings, get_settings
from local.daemons import (
    _socket_vmnet_running,
    ipmi_sim_running,
    start_ipmi_sim,
    start_socket_vmnet,
    start_sushy_emulator,
    sushy_running,
)
from local.derived import effective_bmc_ip, effective_console_port
from local.host_ledger import LedgerEntry
from local.host_names import DATA_BRIDGE, LEGACY_DATA_BRIDGE, canonical_data_bridge, slot_name
from local.host_os import HostOS, host_os
from local.logger import log
from local.network import (
    BOOTPTAB_PATH,
    NatRule,
    _recover_orphaned_nics,
    add_lo_alias,
    attach_data_plane_tap,
    bootptab_section_present,
    data_plane_bridge_present,
    data_plane_nat_present,
    detached_data_plane_taps,
    ensure_data_plane_bridge,
    lo_aliases,
    nat_rules,
    reject_routes,
    remove_bmc_reject_route,
    remove_bridge_nat,
    remove_lo_alias,
    write_bootptab,
)
from local.node_ops import _stdout_fd_to_stderr
from local.process_utils import VirshUnusable, ensure_sudo_cached, virsh
from local.schema import Fleet
from local.status import _virsh_domstate

if TYPE_CHECKING:
    from local.verify_baremetal import BareMetalLiveState

# bare-metal probing is per-box network I/O, so a fleet of dead BMCs is unbounded without a deadline; the
# lab passes its own budget and derives its exec timeout from it, this default only covers a hand-run CLI.
DEFAULT_PROBE_BUDGET_SECONDS = 120.0


class VerifyStatus(StrEnum):
    HEALTHY = "healthy"
    FINDINGS = "findings"
    NO_MANIFEST = "no-manifest"


class FindingKind(StrEnum):
    NO_MANIFEST = "no-manifest"
    DOMAIN_UNDEFINED = "domain-undefined"
    VIRSH_UNUSABLE = "virsh-unusable"
    DOMAIN_NOT_RUNNING = "domain-not-running"
    IPMI_SIM_DOWN = "ipmi-sim-down"
    SUSHY_DOWN = "sushy-down"
    LO_ALIAS_MISSING = "lo-alias-missing"
    VMNET_SOCKET_MISSING = "vmnet-socket-missing"
    BOOTPTAB_MISSING = "bootptab-missing"
    DATA_BRIDGE_MISSING = "data-bridge-missing"
    DATA_BRIDGE_NAT_MISSING = "data-bridge-nat-missing"
    DATA_BRIDGE_TAP_DETACHED = "data-bridge-tap-detached"
    ORPHAN_DOMAIN = "orphan-domain"
    STALE_HOST_STATE = "stale-host-state"
    BMC_UNREACHABLE = "bmc-unreachable"
    BMC_AUTH_FAILED = "bmc-auth-failed"
    NO_HUB_DEVICE = "no-hub-device"
    IDENTITY_SPLIT = "identity-split"
    # the lab composes boot readiness over HTTP; this engine emits none, but test_verify_parity pins the set
    BOOT_READINESS = "boot-readiness"


class _Wire(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)


class VerifyFinding(_Wire):
    node: str | None = None
    kind: FindingKind
    healable: bool
    detail: str


class VerifySummary(_Wire):
    checked: int
    ok: int
    findings: int


class VerifyPlanes(_Wire):
    vm: bool
    baremetal: bool


class VerifyReport(_Wire):
    status: VerifyStatus
    planes: VerifyPlanes | None
    findings: list[VerifyFinding]
    summary: VerifySummary

    def model_dump_wire(self) -> dict:
        return self.model_dump(by_alias=True, mode="json")


@dataclass
class NodeLiveState:
    name: str
    domstate: str
    ipmi_sim: bool
    sushy: bool
    lo_alias_present: bool
    vmnet_socket_present: bool | None = None  # macOS only; None off macOS


@dataclass
class LiveState:
    nodes: list[NodeLiveState] = field(default_factory=list)
    tagged_domains: list[str] = field(default_factory=list)
    virsh_error: str | None = None  # set when virsh itself fails; nodes is then empty
    bootptab_present: bool | None = None  # macOS only; None off macOS
    data_bridge_present: bool | None = None  # linux only; None on macOS
    data_bridge_nat_present: bool | None = None  # linux only; None on macOS or when sudo -n is refused
    detached_taps: list[str] | None = None  # linux only; running domains' taps the data bridge lost
    lo_aliases: list[str] = field(default_factory=list)
    reject_routes: list[str] = field(default_factory=list)
    sibling_bindings: list[SlotBindings] | None = None  # None when the host slot registry cannot be read
    nat_rules: list[NatRule] | None = None  # linux only; None on macOS or when sudo -n is refused
    ledger: list[LedgerEntry] = field(default_factory=list)


@dataclass(frozen=True)
class SlotBindings:
    """What a stack slot legitimately holds on the host: its BMC and data cidrs, its data bridge, and the
    host state its ledger records adding."""

    slot: int
    bmc_cidr: str
    data_cidr: str
    bridge: str
    manifest_present: bool
    ledger: tuple[LedgerEntry, ...] = ()


@dataclass
class StaleEntries:
    aliases: list[str] = field(default_factory=list)
    routes: list[str] = field(default_factory=list)
    rules: list[NatRule] = field(default_factory=list)

    def any(self) -> bool:
        return bool(self.aliases or self.routes or self.rules)


# ===== live collector (I/O only) =====

_REGISTRY_ENTRY = re.compile(r"stack-\d+\.json")
_MAX_SLOT = 46  # assert_slot's bound in devenv/lib/stack-registry.sh


def _registry_dir() -> Path:
    """devenv/lib/stack-registry.sh's registry_dir: an empty XDG_STATE_HOME falls back like an unset one.

    Reads the pre-rebrand brokkr-local folder while it is the only one; only devenv/lib/local-state.sh moves it.
    """
    parent = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state")
    current, legacy = parent / "hydraos-local", parent / "brokkr-local"
    return (legacy if legacy.exists() and not current.exists() else current) / "stacks"


def _registered_slots() -> list[int] | None:
    """Every slot the host registry holds, or None when it, or any entry in it, cannot be read."""
    try:
        entries = [p for p in _registry_dir().iterdir() if _REGISTRY_ENTRY.fullmatch(p.name)]
        slots = [json.loads(p.read_text())["slot"] for p in entries]
    except (OSError, ValueError, KeyError, TypeError):
        return None
    if not all(isinstance(s, int) and not isinstance(s, bool) and 0 <= s <= _MAX_SLOT for s in slots):
        return None
    return slots


def slot_state_root(slot: int) -> Path:
    # devenv.nix roots each slot's LOCAL_STATE here: slot 0 keeps the legacy unsuffixed tree
    return Path.home() / ".local/share" / ("local" if slot == 0 else f"local-s{slot}")


def _slot_bindings(slot: int) -> SlotBindings:
    """A slot's applied BMC and data cidrs, each falling back to the default the stack renders for it, and
    its host-state ledger."""
    state = StateSettings(LOCAL_STATE=slot_state_root(slot))
    try:
        manifest = applied.read(applied.applied_path(state))
    except OSError:
        manifest = None
    network = manifest.network if manifest else {}
    # the per-slot network defaults and LOCAL_DATA_BRIDGE of devenv/modules/fleet-topology.nix
    return SlotBindings(
        slot=slot,
        bmc_cidr=network.get("bmc_cidr") or f"192.168.{105 + slot}.0/24",
        data_cidr=network.get("cidr") or f"192.168.{200 + slot}.0/24",
        bridge=slot_name(DATA_BRIDGE, slot),
        manifest_present=manifest is not None,
        ledger=tuple(host_ledger.read(host_ledger.ledger_path(state))),
    )


def _sibling_stack_bindings(own_slot: int) -> list[SlotBindings] | None:
    """The bindings every other registered stack slot owns, or None when the host registry cannot be read."""
    slots = _registered_slots()
    if slots is None:
        log.skip(f"stale host-state check: the stack registry at {_registry_dir()} cannot be read")
        return None
    return [_slot_bindings(slot) for slot in sorted(set(slots) - {own_slot})]


def collect_live_state(manifest: AppliedManifest) -> LiveState:
    """Probe every applied vm node's live daemons/domain plus fleet-level orphans/bootptab, the
    host's loopback aliases and reject routes, and the cidrs its other registered stacks own.

    ONE loopback read backs both the per-node alias membership test (a set lookup) and the stale
    host-state check, not a probe per node. Every read but the Linux NAT probe is sudo-free —
    observing a root ipmi_sim needs no privilege; ``iptables -C`` does, and runs under ``sudo -n``."""
    from local.fleet import hydraos_tagged_domains

    is_macos = host_os() == "macos"
    aliases = lo_aliases()
    lo_present = set(aliases)
    data_cidr = manifest.network.get("cidr", "")
    probe_data_plane = not is_macos and bool(data_cidr)
    virsh_error: str | None = None
    try:
        nodes = [
            NodeLiveState(
                name=an.name,
                domstate=_virsh_domstate(an.name),
                ipmi_sim=ipmi_sim_running(an.name),
                sushy=sushy_running(an.name),
                lo_alias_present=an.bmc_ip in lo_present,
                vmnet_socket_present=_socket_vmnet_running(an.name) if is_macos else None,
            )
            for an in manifest.nodes
        ]
    except VirshUnusable as e:
        nodes, virsh_error = [], e.stderr
    return LiveState(
        nodes=nodes,
        virsh_error=virsh_error,
        tagged_domains=hydraos_tagged_domains(),
        bootptab_present=bootptab_section_present() if is_macos else None,
        data_bridge_present=data_plane_bridge_present(data_cidr) if probe_data_plane else None,
        data_bridge_nat_present=data_plane_nat_present(data_cidr) if probe_data_plane else None,
        detached_taps=detached_data_plane_taps(
            get_settings().paths.data_bridge, [n.name for n in nodes if n.domstate == "running"]
        )
        if probe_data_plane
        else None,
        lo_aliases=aliases,
        reject_routes=reject_routes(),
        sibling_bindings=_sibling_stack_bindings(get_settings().sim.slot),
        nat_rules=None if is_macos else nat_rules(),
        ledger=host_ledger.read(),
    )


# ===== pure classifier =====


def _classify_node(
    name: str, bmc_ip: str, ls: NodeLiveState | None, host_os: HostOS, seeded_in_hub: bool
) -> list[VerifyFinding]:
    if ls is None:
        return []
    # An undefined domain was never instantiated — apply's job, not a daemon repair; the per-node
    # daemon checks below would only pile on noise, so report the one actionable finding and stop.
    if ls.domstate == "undefined":
        return [
            VerifyFinding(
                node=name,
                kind=FindingKind.DOMAIN_UNDEFINED,
                healable=False,
                detail="libvirt domain is undefined — run `task sim:fleet:apply` to (re)build it",
            )
        ]
    out: list[VerifyFinding] = []
    # shut off is the healthy state of a seed: none node (the hub powers it on), so no finding and no heal
    dormant_off = not seeded_in_hub and ls.domstate == "shut off"
    if ls.domstate != "running" and not dormant_off:
        out.append(
            VerifyFinding(
                node=name,
                kind=FindingKind.DOMAIN_NOT_RUNNING,
                healable=True,
                detail=f"libvirt domain is {ls.domstate!r} — power it on",
            )
        )
    if not ls.ipmi_sim:
        out.append(
            VerifyFinding(node=name, kind=FindingKind.IPMI_SIM_DOWN, healable=True, detail="ipmi_sim (BMC) is down")
        )
    if not ls.sushy:
        out.append(
            VerifyFinding(
                node=name, kind=FindingKind.SUSHY_DOWN, healable=True, detail="sushy-emulator (Redfish) is down"
            )
        )
    if not ls.lo_alias_present:
        out.append(
            VerifyFinding(
                node=name,
                kind=FindingKind.LO_ALIAS_MISSING,
                healable=True,
                detail=f"BMC loopback alias {bmc_ip} is missing",
            )
        )
    if host_os == "macos" and ls.vmnet_socket_present is False:
        out.append(
            VerifyFinding(
                node=name,
                kind=FindingKind.VMNET_SOCKET_MISSING,
                healable=True,
                detail="socket_vmnet daemon/socket is missing",
            )
        )
    return out


def _classify_fleet(manifest: AppliedManifest, live: LiveState, host_os: HostOS) -> list[VerifyFinding]:
    out: list[VerifyFinding] = []
    manifest_names = {n.name for n in manifest.nodes}
    for dom in live.tagged_domains:
        if dom not in manifest_names:
            out.append(
                VerifyFinding(
                    node=dom,
                    kind=FindingKind.ORPHAN_DOMAIN,
                    healable=False,
                    detail="tagged libvirt domain is not in the applied manifest — adopt via apply or undefine it",
                )
            )
    if host_os == "macos" and live.bootptab_present is False:
        out.append(
            VerifyFinding(
                node=None,
                kind=FindingKind.BOOTPTAB_MISSING,
                healable=True,
                detail=f"this slot's section of {BOOTPTAB_PATH} is missing (static data-plane MAC→IP bindings)",
            )
        )
    if host_os == "linux" and live.data_bridge_present is False:
        out.append(
            VerifyFinding(
                node=None,
                kind=FindingKind.DATA_BRIDGE_MISSING,
                healable=True,
                detail="the data-plane bridge is missing or lacks its gateway address — guests cannot reach the spoke",
            )
        )
    if host_os == "linux" and live.data_bridge_nat_present is False:
        out.append(
            VerifyFinding(
                node=None,
                kind=FindingKind.DATA_BRIDGE_NAT_MISSING,
                healable=True,
                detail=f"the MASQUERADE rule for {manifest.network.get('cidr')} is missing — "
                "guests have no route off the host",
            )
        )
    if host_os == "linux" and live.detached_taps:
        out.append(
            VerifyFinding(
                node=None,
                kind=FindingKind.DATA_BRIDGE_TAP_DETACHED,
                healable=True,
                detail=f"running guests' taps {', '.join(live.detached_taps)} are not on the data-plane bridge — "
                "those guests have no data plane",
            )
        )
    bindings = _bindings(manifest, live)
    if bindings is not None:
        owned, unowned = split_by_owner(stale_host_entries(live, bindings), live.ledger, bindings)
        if owned.any():
            out.append(
                VerifyFinding(
                    node=None,
                    kind=FindingKind.STALE_HOST_STATE,
                    healable=True,
                    detail=f"{_stale_phrase(owned)} lie outside every registered stack's bindings — "
                    "this slot's ledger records adding them",
                )
            )
        if unowned.any():
            out.append(
                VerifyFinding(
                    node=None,
                    kind=FindingKind.STALE_HOST_STATE,
                    healable=False,
                    detail=f"{_stale_phrase(unowned)} lie outside every registered stack's bindings — "
                    "left by an earlier network generation",
                )
            )
    return out


def _parsed_networks(cidrs: list[str]) -> list[ipaddress.IPv4Network | ipaddress.IPv6Network]:
    nets = []
    for cidr in cidrs:
        try:
            nets.append(ipaddress.ip_network(cidr, strict=False))
        except ValueError:
            continue
    return nets


_SIM_BRIDGE = re.compile(rf"({DATA_BRIDGE}|{LEGACY_DATA_BRIDGE})(-s\d+)?")


def _bindings(manifest: AppliedManifest, live: LiveState) -> list[SlotBindings] | None:
    """This slot's applied bindings plus every registered sibling's, or None when the registry was
    unreadable (a sibling's state could pass for stale) or the manifest names no cidr."""
    bmc, data = manifest.network.get("bmc_cidr", ""), manifest.network.get("cidr", "")
    if live.sibling_bindings is None or not _parsed_networks([bmc, data]):
        return None
    s = get_settings()
    own = SlotBindings(s.sim.slot, bmc, data, s.paths.data_bridge, manifest_present=True)
    return [own, *live.sibling_bindings]


def _network(cidr: str) -> str | None:
    nets = _parsed_networks([cidr])
    return str(nets[0]) if nets else None


def stale_host_entries(live: LiveState, bindings: list[SlotBindings]) -> StaleEntries:
    """Loopback aliases, reject routes and bridge-nat rules outside every binding. A rule matches by its
    (bridge, cidr) pair, so a sibling's cidr forwarded from this slot's bridge is stale. Only the sim's
    own bridges are judged, under either name of a slot's bridge, so a stack still on the pre-rebrand name
    keeps its rules; an operator's other br-* bridge is never named. A masquerade
    carries no bridge, so it is judged only when a sim forward accept or a ledgered bridge-nat shares its
    cidr; a bare one is libvirt's or the operator's."""
    nets = _parsed_networks([c for b in bindings for c in (b.bmc_cidr, b.data_cidr)])
    aliases = [
        ip
        for ip in live.lo_aliases
        if not ipaddress.ip_address(ip).is_loopback and not any(ipaddress.ip_address(ip) in n for n in nets)
    ]
    routes = [r for r in live.reject_routes if not any(ipaddress.ip_network(r).subnet_of(n) for n in nets)]
    pairs = {(canonical_data_bridge(b.bridge), _network(b.data_cidr)) for b in bindings}
    data_cidrs = {cidr for _, cidr in pairs}
    bridges = {canonical_data_bridge(b.bridge) for b in bindings}
    sim_cidrs = {
        r.cidr
        for r in live.nat_rules or []
        if r.shape == "forward-accept" and r.bridge and _SIM_BRIDGE.fullmatch(r.bridge)
    } | {e.value for e in (*live.ledger, *(e for b in bindings for e in b.ledger)) if e.kind == "bridge-nat"}
    rules = [
        r
        for r in live.nat_rules or []
        if (r.bridge is None or _SIM_BRIDGE.fullmatch(r.bridge))
        and (
            (r.shape == "masquerade" and r.cidr not in data_cidrs and r.cidr in sim_cidrs)
            or (r.shape == "forward-accept" and (canonical_data_bridge(r.bridge or ""), r.cidr) not in pairs)
            or (r.shape == "forward-related" and canonical_data_bridge(r.bridge or "") not in bridges)
        )
    ]
    return StaleEntries(aliases=aliases, routes=routes, rules=rules)


def split_by_owner(
    entries: StaleEntries, own: list[LedgerEntry], bindings: list[SlotBindings]
) -> tuple[StaleEntries, StaleEntries]:
    """(owned, unowned), the one ownership rule verify, heal and the sweep share. Owned entries are in
    ``own``, the calling slot's ledger, so its heal may remove them; unowned entries are in no registered
    slot's ledger, so only the sweep may. An entry another slot's ledger records is in neither: that
    slot's heal removes it. The sweep passes no ``own`` ledger, so every slot's entries count as another's."""
    owned, rest = _split_by_ledger(entries, own)
    _, unowned = _split_by_ledger(rest, [e for b in bindings for e in b.ledger])
    return owned, unowned


def nat_del_pairs(rules: list[NatRule], ledger: Sequence[LedgerEntry] = ()) -> list[tuple[str, str]]:
    """The (bridge, cidr) pairs whose nat-del removes these rules. A masquerade carries no bridge, and
    nat-del deletes it per cidr, so it rides a ledgered pair on its cidr or else any sim bridge name."""
    pairs = [(r.bridge, r.cidr) for r in rules if r.shape == "forward-accept" and r.bridge and r.cidr]
    for r in rules:
        if r.shape != "masquerade" or not r.cidr:
            continue
        ledgered = [(e.bridge, e.value) for e in ledger if e.kind == "bridge-nat" and e.bridge and e.value == r.cidr]
        if ledgered:
            pairs += ledgered
        elif not any(cidr == r.cidr for _, cidr in pairs):
            pairs.append((DATA_BRIDGE, r.cidr))
    return list(dict.fromkeys(pairs))


def _split_by_ledger(entries: StaleEntries, ledger: list[LedgerEntry]) -> tuple[StaleEntries, StaleEntries]:
    """(recorded, unrecorded) against one ledger. A masquerade belongs to a cidr, not a bridge, so any
    ledgered pair on its cidr records it; a bridge's related accept goes only with the bridge, which heal
    never deletes."""
    aliases = {e.value for e in ledger if e.kind == "lo-alias"}
    routes = {e.value for e in ledger if e.kind == "bmc-route"}
    pairs = {(e.bridge, e.value) for e in ledger if e.kind == "bridge-nat"}
    cidrs = {cidr for _, cidr in pairs}

    def owns(r: NatRule) -> bool:
        return (r.shape == "forward-accept" and (r.bridge, r.cidr) in pairs) or (
            r.shape == "masquerade" and r.cidr in cidrs
        )

    return (
        StaleEntries(
            [a for a in entries.aliases if a in aliases],
            [r for r in entries.routes if r in routes],
            [r for r in entries.rules if owns(r)],
        ),
        StaleEntries(
            [a for a in entries.aliases if a not in aliases],
            [r for r in entries.routes if r not in routes],
            [r for r in entries.rules if not owns(r)],
        ),
    )


def _rule_phrase(r: NatRule) -> str:
    if r.shape == "masquerade":
        return f"MASQUERADE {r.cidr}"
    if r.shape == "forward-accept":
        return f"FORWARD {r.bridge} {r.cidr}"
    return f"FORWARD related {r.bridge}"


def _stale_phrase(entries: StaleEntries) -> str:
    parts = [f"loopback aliases {', '.join(entries.aliases)}"] if entries.aliases else []
    parts += [f"reject routes {', '.join(entries.routes)}"] if entries.routes else []
    parts += [f"NAT rules {', '.join(_rule_phrase(r) for r in entries.rules)}"] if entries.rules else []
    return " and ".join(parts)


def build_verify_report(
    manifest: AppliedManifest | None,
    live: LiveState | None,
    host_os: HostOS,
    bm_live: BareMetalLiveState | None = None,
) -> VerifyReport:
    """Classify a manifest + live snapshots into a report (pure — no I/O).

    ``manifest is None`` → one non-healable ``no-manifest`` finding. Each plane is classified when
    its roster is populated — VM nodes against ``live``, bare-metal boxes against ``bm_live`` — and
    the summary sums the planes; a box with no snapshot is reported unreachable, never healthy."""
    if manifest is None:
        finding = VerifyFinding(
            node=None,
            kind=FindingKind.NO_MANIFEST,
            healable=False,
            detail="no applied manifest — bring the fleet up with `task up` before verifying",
        )
        return VerifyReport(
            status=VerifyStatus.NO_MANIFEST,
            planes=None,
            findings=[finding],
            summary=VerifySummary(checked=0, ok=0, findings=1),
        )
    findings: list[VerifyFinding] = []
    checked = 0
    ok = 0
    if manifest.nodes:
        live = live or LiveState()
        live_by_name = {n.name: n for n in live.nodes}
        if live.virsh_error is not None:
            # one cause for every node: per-node domain-undefined findings would send the operator to apply
            findings.append(
                VerifyFinding(
                    node=None,
                    kind=FindingKind.VIRSH_UNUSABLE,
                    healable=False,
                    detail=f"virsh cannot read any domain state: {live.virsh_error or 'no stderr'}",
                )
            )
        else:
            for an in manifest.nodes:
                node_findings = _classify_node(an.name, an.bmc_ip, live_by_name.get(an.name), host_os, an.seeded_in_hub)
                if node_findings:
                    findings.extend(node_findings)
                else:
                    ok += 1
        findings.extend(_classify_fleet(manifest, live, host_os))
        checked += len(manifest.nodes)
    if manifest.bm_nodes:
        from local.verify_baremetal import classify_baremetal

        bm_findings = classify_baremetal(manifest, bm_live)
        findings.extend(bm_findings)
        checked += len(manifest.bm_nodes)
        ok += len(manifest.bm_nodes) - len({f.node for f in bm_findings})

    status = VerifyStatus.HEALTHY if not findings else VerifyStatus.FINDINGS
    vm, bm = applied.planes_of(manifest.nodes, manifest.bm_nodes)
    return VerifyReport(
        status=status,
        planes=VerifyPlanes(vm=vm, baremetal=bm),
        findings=findings,
        summary=VerifySummary(checked=checked, ok=ok, findings=len(findings)),
    )


# ===== heal executor =====


_FLEET_WIDE_KINDS = (
    FindingKind.BOOTPTAB_MISSING,
    FindingKind.VMNET_SOCKET_MISSING,
    FindingKind.DATA_BRIDGE_MISSING,
    FindingKind.DATA_BRIDGE_NAT_MISSING,
    FindingKind.DATA_BRIDGE_TAP_DETACHED,
)


def _drifted_node_names(diff: applied.FleetDiff) -> set[str]:
    return (
        {n.name for n in diff.nodes.changed} | {n.name for n in diff.nodes.added} | {n.name for n in diff.nodes.removed}
    )


def heal_findings(
    fleet: Fleet,
    applied_manifest: AppliedManifest,
    report: VerifyReport,
    host_os: HostOS,
    desired: Fleet | None = None,
) -> None:
    """Repair every healable finding for the *applied* topology, in a dependency-safe order.

    ``desired`` is the topology the drift refusal diffs against when it is not the staged ``fleet``
    (the lab's saved config, which reaches fleet.yml only on apply); repairs always use ``fleet``.

    Ordering constraints: refuse before any privileged op if the desired fleet has drifted for a
    finding's node (heal is not apply — a rebuild is needed, `task sim:fleet:apply`); then bootptab
    and socket_vmnet (macOS) or the data-plane bridge and its NAT (Linux), fleet-wide, before
    per-node repairs; per node the loopback alias before ipmi_sim (which binds it); and the ledgered
    stale host state last, re-read after every repair that could have changed it. Node objects
    come from :meth:`Fleet.nodes` by name, never reconstructed from ``AppliedNode.fields`` (an
    override would desync the binds)."""
    healable = [f for f in report.findings if f.healable]
    if not healable:
        return

    diff = applied.diff(desired or fleet, applied_manifest, host_os)
    drifted = _drifted_node_names(diff)
    blocked = sorted({f.node for f in healable if f.node and f.node in drifted})
    if blocked:
        raise SystemExit(
            f"refusing to heal {blocked}: the applied topology has drifted for these node(s) — "
            "run `task sim:fleet:apply` first (verify --heal repairs daemons, it is not apply)"
        )
    # bootptab/socket_vmnet/the data-plane bridge consume the whole desired fleet, so ANY drift (incl.
    # network-only, which _drifted_node_names can't see) would encode un-applied topology into the data plane
    fleet_wide = sorted(f.kind.value for f in healable if f.kind in _FLEET_WIDE_KINDS)
    if fleet_wide and not diff.in_sync:
        raise SystemExit(
            f"refusing fleet-wide heal(s) {fleet_wide}: the desired topology has drifted from the applied topology — "
            "run `task sim:fleet:apply` first (verify --heal repairs daemons, it is not apply)"
        )

    ensure_sudo_cached()
    idx_by_name = {n.name: i for i, n in enumerate(fleet.nodes)}
    node_by_name = {n.name: n for n in fleet.nodes}
    kinds = {f.kind for f in healable}

    if host_os == "macos" and FindingKind.BOOTPTAB_MISSING in kinds:
        write_bootptab(fleet)
    if host_os == "macos" and FindingKind.VMNET_SOCKET_MISSING in kinds:
        # DHCP mode needs the spoke's raw /dev/bpf sockets, revoked on `fleet down`; grant before the
        # restart, mirroring VmOps.up — a socket-only restart would report healthy while DHCP stays broken
        if fleet.network.dhcp:
            from local.fleet import grant_bpf

            grant_bpf()
        restarted = start_socket_vmnet(fleet)
        for name in _recover_orphaned_nics(restarted):
            idx = idx_by_name.get(name)
            if idx is not None:
                _redefine_and_restart(fleet, fleet.nodes[idx], idx)
    if host_os == "linux" and kinds & {FindingKind.DATA_BRIDGE_MISSING, FindingKind.DATA_BRIDGE_NAT_MISSING}:
        ensure_data_plane_bridge(fleet)
    if host_os == "linux" and kinds & {
        FindingKind.DATA_BRIDGE_MISSING,
        FindingKind.DATA_BRIDGE_NAT_MISSING,
        FindingKind.DATA_BRIDGE_TAP_DETACHED,
    }:
        # recomputed after the ensure: a recreated bridge has just dropped every tap the classify saw attached
        bridge = get_settings().paths.data_bridge
        for tap in detached_data_plane_taps(bridge, [n.name for n in fleet.nodes]):
            attach_data_plane_tap(bridge, tap)

    node_kinds: dict[str, set[FindingKind]] = {}
    for f in healable:
        if f.node is not None:
            node_kinds.setdefault(f.node, set()).add(f.kind)
    for name, node_finding_kinds in node_kinds.items():
        node = node_by_name.get(name)
        idx = idx_by_name.get(name)
        if node is None or idx is None:
            continue
        bmc = effective_bmc_ip(node, fleet.network.bmc_cidr, idx)
        if FindingKind.LO_ALIAS_MISSING in node_finding_kinds:
            add_lo_alias(bmc)
        if FindingKind.IPMI_SIM_DOWN in node_finding_kinds:
            start_ipmi_sim(node, bmc, effective_console_port(node, idx))
        if FindingKind.SUSHY_DOWN in node_finding_kinds:
            start_sushy_emulator(node, bmc)
        if FindingKind.DOMAIN_NOT_RUNNING in node_finding_kinds:
            # re-probe at heal time — the domain may have self-recovered in the classify→heal window
            # (concurrent start, qemu auto-resume from an I/O pause); both `start` and `resume` error on a
            # running domain, so no-op it. paused/pmsuspended needs resume; anything else needs start.
            state = _virsh_domstate(node.name)
            if state in ("paused", "pmsuspended"):
                virsh("resume", node.name, capture=True)
            elif state != "running":
                virsh("start", node.name, capture=True)

    if FindingKind.STALE_HOST_STATE in kinds:
        _remove_owned_stale_state(applied_manifest, host_os)


def _remove_owned_stale_state(manifest: AppliedManifest, host_os: HostOS) -> None:
    """Remove the stale host state this slot's ledger owns, re-read now so nothing the classify saw
    and another writer has since changed is touched. Unowned state is left for `task sim:host:sweep`."""
    live = LiveState(
        lo_aliases=lo_aliases(),
        reject_routes=reject_routes(),
        sibling_bindings=_sibling_stack_bindings(get_settings().sim.slot),
        nat_rules=None if host_os == "macos" else nat_rules(),
        ledger=host_ledger.read(),
    )
    bindings = _bindings(manifest, live)
    if bindings is None:
        return
    owned, _ = split_by_owner(stale_host_entries(live, bindings), live.ledger, bindings)
    for ip in owned.aliases:
        remove_lo_alias(ip)
    for cidr in owned.routes:
        remove_bmc_reject_route(cidr)
    for bridge, cidr in nat_del_pairs(owned.rules, live.ledger):
        remove_bridge_nat(bridge, cidr)


# ===== orchestration (CLI-facing) =====


# details carry only facts; a non-healable kind absent here falls back to the apply remedy
_HUMAN_REMEDY: dict[FindingKind, str] = {
    FindingKind.STALE_HOST_STATE: " (task sim:host:sweep)",
    FindingKind.VIRSH_UNUSABLE: " (point LOCAL_VIRSH_BIN at a virsh that loads its own libvirt)",
}


def _emit_human(report: VerifyReport) -> None:
    if report.status == VerifyStatus.HEALTHY:
        log.success(f"fleet verify: healthy — {report.summary.checked} node(s) checked, no findings")
        return
    for f in report.findings:
        target = f.node or "fleet"
        suffix = "" if f.healable else _HUMAN_REMEDY.get(f.kind, " (needs apply — not auto-healable)")
        log.warn(f"{target}: {f.kind.value} — {f.detail}{suffix}")


def run_verify(
    fleet: Fleet | None,
    manifest: AppliedManifest | None,
    *,
    heal: bool = False,
    as_json: bool = False,
    probe_budget_seconds: float = DEFAULT_PROBE_BUDGET_SECONDS,
    desired: Fleet | None = None,
) -> int:
    """Verify (and optionally heal) the applied fleet; 0 healthy / 2 findings remain. With ``heal``, stale
    host state no ledger owns is only a warning: heal may not remove it, so it alone still exits 0.

    ``--json`` keeps stdout a pure ``VerifyReport`` envelope: the logger routes to stderr and fd 1
    is pointed at stderr while the collect/heal probes shell out (pgrep/virsh)."""
    if as_json:
        log.use_stderr_only()
    with _stdout_fd_to_stderr(as_json):
        if manifest is None:
            report = build_verify_report(manifest, None, host_os())
        else:
            from local.verify_baremetal import collect_baremetal_live_state

            vm_live = collect_live_state(manifest) if manifest.nodes else None
            bm_live = (
                collect_baremetal_live_state(manifest, probe_budget_seconds=probe_budget_seconds)
                if manifest.bm_nodes
                else None
            )
            report = build_verify_report(manifest, vm_live, host_os(), bm_live)
            if heal and any(f.healable for f in report.findings):
                if fleet is None:
                    raise SystemExit("cannot heal: no fleet.yml found — run `task up` (or fleet:init) first")
                heal_findings(fleet, manifest, report, host_os(), desired)
                # heal only repairs this host's VM daemons, so only the VM snapshot is retaken
                report = build_verify_report(manifest, collect_live_state(manifest), host_os(), bm_live)
    if as_json:
        print(report.model_dump_json(by_alias=True), flush=True)
    else:
        _emit_human(report)
    if heal:
        return 0 if all(f.kind == FindingKind.STALE_HOST_STATE and not f.healable for f in report.findings) else 2
    return 0 if report.status == VerifyStatus.HEALTHY else 2
