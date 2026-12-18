"""Fleet orchestration entry-point glue — apply, tear down, or nuke the sim fleet.

Run via ``python -m local.fleet <init|up|down|nuke> [opts]``; heavy lifting lives
in local.process_utils / local.prefetch / local.daemons / local.pxe.
"""

from __future__ import annotations

import argparse
import functools
import ipaddress
import json
import os
import shutil
import sys
from pathlib import Path
from typing import Any, Literal

import redis
import yaml
from pydantic import ValidationError

from local import applied, host_ledger, progress, verify
from local.applied import FleetDiff
from local.apply_exec import (
    _execute_item,
    _journal_add,
    _journal_clear,
    _journal_read,
    _refresh_data_network_if_needed,
)
from local.apply_plan import ApplyPlan, NodeAction, build_apply_plan
from local.config import get_settings
from local.daemons import (
    ipmi_sim_registered_names,
    purge_ipmi_sim,
    start_ipmi_sim,
    start_socket_vmnet,
    start_sushy_emulator,
    stop_socket_vmnet,
    stop_sushy_emulator,
)
from local.derived import effective_bmc_ip, effective_console_port, effective_node_ip, node_uuid
from local.device_atoms import (
    live_seeded_atoms,
    scan_retired_sim_devices,
    stale_netplan_suffixes,
    withdraw_device_atoms,
)
from local.grub_build import build_grub_binaries
from local.host_os import accel_forced, detect_accel, host_os
from local.live_initrd import build_bridge_agent_initrd, build_live_initrd
from local.logger import log
from local.network import (
    _recover_orphaned_nics,
    add_bmc_reject_route,
    add_lo0_alias,
    add_lo_alias,
    bmc_lo_aliases,
    ensure_data_plane_bridge,
    iface_addrs,
    lo_aliases,
    log_priv_failure,
    nat_rules,
    reject_routes,
    remove_bmc_reject_route,
    remove_bootptab,
    remove_bridge_nat,
    remove_lo0_alias,
    remove_lo_alias,
    write_bootptab,
)
from local.node_ops import run_node_verb
from local.prefetch import (
    assert_discovery_images_served,
    prefetch_node_discovery_initrd,
    wait_for_spoke,
    wait_for_spoke_on_host,
)
from local.process_utils import (
    VirshUnusable,
    _domain_metadata,
    _own_tag,
    _require_slot_owned,
    _slot_owns_domain,
    cmd_succeeds,
    ensure_sudo_cached,
    iface_ipv4,
    iface_is_up,
    run,
    sudo_priv,
    virsh,
)
from local.progress import Phase, Step
from local.pxe import build_ipxe_dhcp_image, build_ipxe_for_node
from local.render_all import render_fleet_to_dir
from local.schema import Fleet, Node, load_fleet
from local.status import _virsh_domstate
from local.stores import HubDB
from local.verify import DEFAULT_PROBE_BUDGET_SECONDS, run_verify


def resolve_index(arg: str, fleet: Fleet | None) -> int:
    if fleet is None:
        raise SystemExit("no fleet.yml found — run `task up` (or fleet:init) first")
    if arg.isdigit():
        idx = int(arg)
        if not 0 <= idx < len(fleet.nodes):
            raise SystemExit(f"node index {idx} out of range (fleet has {len(fleet.nodes)} nodes)")
        return idx
    for i, node in enumerate(fleet.nodes):
        if node.name == arg:
            return i
    raise SystemExit(f"unknown node {arg!r} (not a fleet node name or index)")


# ===== preflight =====


class PreflightError(RuntimeError):
    """A preflight check found a blocking problem.

    Deliberately not a ``SystemExit``: ``_records_failure`` catches ``Exception``, so a
    ``sys.exit(1)`` here would sail past it and leave fleet-progress.json with no failure stamp.
    """


TCG_DEGRADATION_PREAMBLE = """\
KVM is not available. This fleet uses TCG software emulation instead.
TCG emulates each CPU instruction in software.
VM boot and OS install become 5 to 20 times slower. Some spoke timeouts can expire.
A running VM keeps its accelerator. A KVM repair applies on the next cold cycle."""

TCG_DEGRADATION_CAUSES = """\
Cause 1: the guest has no /dev/kvm.
  Enable nested virtualization on the hypervisor.
  On Proxmox, set the guest CPU type to 'host'.
  Power the guest off, then on. A reset does not add CPU flags.
  Run 'grep -c -E " (vmx|svm) " /proc/cpuinfo'. A zero means the CPU type is wrong.
Cause 2: /dev/kvm exists, but the libvirt qemu user cannot read and write it.
  Add that user to the group that owns /dev/kvm.
  Restart libvirtd.
To force one backend, set LOCAL_ACCEL to kvm, tcg, or hvf."""

TCG_DEGRADATION_FORCED = """\
LOCAL_ACCEL is set to tcg, so this fleet emulates by choice and not because the host refused KVM.
Unset LOCAL_ACCEL to auto-detect the accelerator again."""

TCG_DEGRADATION_BRIEF = "running on TCG software emulation — no KVM, so boot and install are 5 to 20 times slower"


def report_accel_degradation(fleet: Fleet | None = None, *, brief: bool = False) -> None:
    """Report that this fleet will run on TCG software emulation.

    Never a blocker: auto-fallback is the settled default, so this reports and returns rather than
    appending to :func:`preflight`'s issue list. ``brief`` is the one-sentence form for bring-up
    output, where the full block would scroll away.
    """
    if detect_accel() != "tcg":
        return
    if brief:
        log.warn(TCG_DEGRADATION_BRIEF)
        return
    tail = TCG_DEGRADATION_FORCED if get_settings().paths.accel == "tcg" else TCG_DEGRADATION_CAUSES
    log.warn(f"{TCG_DEGRADATION_PREAMBLE}\n{tail}")
    if fleet is not None and any(n.passthrough for n in fleet.nodes):
        log.warn("PCI passthrough is configured, but <hostdev> assignment is meaningless without KVM.")


def preflight(fleet: Fleet | None = None) -> None:
    """Verify required tools and daemons are present; raise ``PreflightError`` listing what is missing.

    TCG degradation is reported here but is never an issue — the fleet still comes up.
    """
    s = get_settings()
    is_mac = host_os() == "macos"
    from local.host_os import host_arch, pkg_hint, qemu_system_pkg_hint

    arch = host_arch()
    qemu_bin = "qemu-system-aarch64" if arch == "arm64" else "qemu-system-x86_64"

    issues: list[str] = []
    if not s.paths.fleet_path.is_file():
        issues.append(f"missing {s.paths.fleet_path}")
    for tool, hint in [
        ("virsh", "brew install libvirt" if is_mac else pkg_hint("libvirt-clients", "libvirt-client", "libvirt")),
        ("qemu-img", "brew install qemu" if is_mac else pkg_hint("qemu-utils", "qemu-img", "qemu-img")),
        (qemu_bin, "brew install qemu" if is_mac else qemu_system_pkg_hint(arch)),
    ]:
        if not shutil.which(tool):
            issues.append(f"{tool} not on PATH ({hint})")
    if is_mac and not s.paths.socket_vmnet_bin.is_file():
        issues.append(f"missing {s.paths.socket_vmnet_bin} (run: task setup)")
    if not s.paths.ipmi_sim.is_file():
        issues.append(f"missing ipmi_sim ({s.paths.ipmi_sim}) — build devenv/pkgs/openipmi.nix / run: task setup")
    if not s.paths.sushy.is_file():
        issues.append("missing sushy-emulator — run: task setup")
    # Without virsh the probe raises FileNotFoundError before the collected issues are reported;
    # the "virsh not on PATH" issue above already names the fix.
    if shutil.which("virsh"):
        reachable, libvirt_err = _libvirt_probe()
        if not reachable:
            issues.append(_libvirt_issue(libvirt_err, is_mac))
    if not is_mac:
        _ensure_memlock(issues)
    report_accel_degradation(fleet)
    if issues:
        for i in issues:
            log.error(i)
        raise PreflightError("preflight failed: " + "; ".join(issues))


def _ensure_memlock(issues: list[str]) -> None:
    """Self-raise this process's memlock to unlimited if under libvirtd's floor."""
    import resource

    floor = 64 * 1024 * 1024  # libvirtd's LimitMEMLOCK — known-good floor
    soft, _ = resource.getrlimit(resource.RLIMIT_MEMLOCK)
    if soft == resource.RLIM_INFINITY or soft >= floor:
        return
    sudo_priv("memlock-raise", str(os.getpid()), check=False)
    soft, _ = resource.getrlimit(resource.RLIMIT_MEMLOCK)
    if soft != resource.RLIM_INFINITY and soft < floor:
        issues.append(
            f"memlock limit too low ({soft // (1024 * 1024)}MB) — qemu-img io_uring will fail. "
            "The sim-priv self-raise didn't take; install passwordless sim sudo with "
            "'devenv tasks run sudo:setup', then re-run."
        )


def _libvirt_probe() -> tuple[bool, str]:
    """Probe libvirt, returning ``(reachable, stderr)``.

    ``cmd_succeeds`` discards stderr, which is where the real cause lives — a socket
    'Permission denied' reads identically to a stopped daemon by exit status alone.
    """
    paths = get_settings().paths
    res = run(paths.virsh_bin, "--connect", paths.libvirt_uri, "list", check=False, capture=True)
    return res.returncode == 0, (res.stderr or "").strip()


def _require_libvirt_for_teardown() -> None:
    """Raise ``VirshUnusable`` unless libvirt answers. The sim's socket URI never auto-spawns the macOS
    daemon that ``stack-down`` stops, but a plain session URI starts libvirt's short-lived one on that socket."""
    # a host without virsh holds no libvirt domains, so a bare-metal-only nuke has nothing to sweep
    if shutil.which(str(get_settings().paths.virsh_bin)) is None:
        return
    reachable, err = _libvirt_probe()
    if not reachable and host_os() == "macos":
        log.info("libvirt is down; start a short-lived session daemon for the teardown")
        # the stack environment sets LIBVIRT_AUTOSTART=0; this start is the deliberate exception
        env = {**os.environ, "LIBVIRT_AUTOSTART": "1"}
        run(get_settings().paths.virsh_bin, "--connect", "qemu:///session", "list", check=False, capture=True, env=env)
        reachable, err = _libvirt_probe()
    if not reachable:
        raise VirshUnusable(err)


# the same default the shell probes expand from ${BROKK_LIBVIRT_SOCKETS:-...}
_LIBVIRT_SOCKETS_DEFAULT = "/var/run/libvirt/libvirt-sock /run/libvirt/virtqemud-sock"


def _libvirt_socket_group() -> str:
    """The group that owns the system libvirt socket, 'libvirt' when no socket can be stat'ed."""
    import grp

    for sock in (os.environ.get("BROKK_LIBVIRT_SOCKETS") or _LIBVIRT_SOCKETS_DEFAULT).split():
        try:
            return grp.getgrgid(os.stat(Path(sock)).st_gid).gr_name
        except (OSError, KeyError):
            continue
    return "libvirt"


def _libvirt_group_membership(group: str) -> Literal["live", "stale", "absent"]:
    """Whether this process holds ``group`` (live), only the group database lists the user in it
    (stale: usermod ran after this login), or neither (absent)."""
    import grp
    import pwd

    try:
        gid = grp.getgrnam(group).gr_gid
    except KeyError:
        return "absent"
    if gid in os.getgroups():
        return "live"
    pw = pwd.getpwuid(os.getuid())
    return "stale" if gid in os.getgrouplist(pw.pw_name, pw.pw_gid) else "absent"


def _libvirt_issue(err: str, is_mac: bool) -> str:
    """The preflight issue for an unreachable libvirt, classified by the daemon's own stderr.

    Telling an operator to start a daemon that is already running, when the socket simply refused
    their uid, sends them down the wrong path for an afternoon.
    """
    if "permission denied" in err.lower():
        if is_mac:
            fix = "check the session socket's owner, then 'sudo brew services restart libvirt'"
        else:
            group = _libvirt_socket_group()
            membership = _libvirt_group_membership(group)
            if membership == "stale":
                fix = (
                    f"the '{group}' group is in the database but not in this process — start a new login, "
                    "then restart the stack from it ('task down && task up'); a control-center recreate keeps "
                    "the old groups"
                )
            elif membership == "live":
                fix = f"this process already holds the '{group}' group — check the socket's owner and mode"
            else:
                fix = (
                    f"add yourself to the '{group}' group ('sudo usermod -aG {group} $USER'), then log out and back in"
                )
        return f"libvirt socket refuses this user (permission denied) — {fix}"
    start = "sudo brew services start libvirt" if is_mac else "sudo systemctl start libvirtd"
    return f"libvirt not reachable ({start})" + (f": {err}" if err else "")


# ===== state dirs =====


def ensure_state_dirs() -> None:
    """Create every state directory local writes into. Idempotent."""
    s = get_settings()
    for d in (
        s.state.root,
        s.state.run_dir,
        s.state.log_dir,
        s.state.boot_artifact_root,
        s.state.iso_cache_root,
        s.state.overlay_root,
        s.state.nvram_root,
        s.state.render_dir,
        s.state.sushy_conf_dir,
        s.state.sushy_log_dir,
    ):
        d.mkdir(parents=True, exist_ok=True)


# ===== render =====


def render_xmls() -> None:
    """Render the per-node libvirt domain XMLs into ``state.render_dir/domains/`` from the on-disk fleet."""
    s = get_settings()
    log.info(f"render fleet.yml → {s.state.render_dir}")
    render_fleet_to_dir(
        s.paths.fleet_path,
        s.state.render_dir,
        s.paths.templates_dir,
        overlay_root=s.state.overlay_root,
        console_log_dir=s.state.log_dir,
    )


# ===== disks + NVRAM =====


def ensure_nvram(node: Node) -> Path:
    """Copy the EDK2 vars template to a per-VM NVRAM file the first time.

    Per-node copy keeps each VM's writable EFI variable store isolated.
    """
    s = get_settings()
    nvram = s.state.nvram_root / f"{node.name}.fd"
    if not nvram.is_file():
        log.info(f"copy EDK2 vars template → {nvram.name}")
        shutil.copyfile(s.paths.edk2_vars_template_path, nvram)
    return nvram


def ensure_overlay(node: Node) -> Path:
    """Create the per-VM OS disk image if missing; return its path.

    Sparse raw on APFS, not qcow2: raw routes guest ``blkdiscard`` through
    ``FALLOC_FL_PUNCH_HOLE`` (holes read zero), honoring the real-SSD discard→zero
    contract that qcow2 breaks at cluster boundaries.
    """
    overlay_root = get_settings().state.overlay_root
    overlay = overlay_root / f"{node.name}.img"
    if not overlay.is_file():
        log.info(f"create OS disk for {node.name} (sparse raw {node.disk_gb}G)")
        run("qemu-img", "create", "-f", "raw", str(overlay), f"{node.disk_gb}G")
    # Extra data disks (fleet builder) — same sparse-raw create, named <node>-d<i>.img.
    for i, d in enumerate(node.disks):
        extra = overlay_root / f"{node.name}-d{i}.img"
        if not extra.is_file():
            log.info(f"create extra disk {i} for {node.name} (sparse raw {d.size_gb}G {d.type})")
            run("qemu-img", "create", "-f", "raw", str(extra), f"{d.size_gb}G")
    return overlay


_bpf_warned = False


def grant_bpf() -> None:
    """macOS: chown /dev/bpf* to the sim user for raw DHCP sockets (opt-in dev mode).
    Caveat: BPF is allocated globally, so this grants L2 capture on ANY host interface; paired with revoke_bpf()."""
    global _bpf_warned
    if not _bpf_warned:
        log.warn(
            "DHCP mode: granting /dev/bpf* ownership to this user for the fleet lifetime — "
            "ALL host-interface L2 traffic becomes readable by this user session (revoked on fleet down)"
        )
    # Set the flag only after a successful grant: if sudo_priv raises (sim-priv not installed, a
    # NOPASSWD race), a later retry must re-show the warning rather than silently expand privilege.
    sudo_priv("bpf-grant")
    _bpf_warned = True


def revoke_bpf() -> None:
    """macOS: restore /dev/bpf* to root ownership (symmetric with grant_bpf)."""
    # Only announce if BPF was actually granted this run: revoke fires on every macOS `fleet down`
    # (idempotent), so an unconditional log would report BPF churn even for non-DHCP fleets.
    if _bpf_warned:
        log.info("revoke /dev/bpf* (restore root ownership)")
    sudo_priv("bpf-revoke", check=False)


def _build_node_ipxe(fleet: Fleet, node: Node) -> None:
    """DHCP mode: one generic per-arch image (idempotent — the 2nd node of an arch is a cache hit),
    shared by all nodes. Static mode: a per-VM binary with the node's baked static IP."""
    if fleet.network.dhcp:
        build_ipxe_dhcp_image(fleet, node.arch)
    else:
        build_ipxe_for_node(fleet, node)


# ===== per-node setup =====


def _log_guest_path_addrs() -> None:
    """The guests reach the spoke through this interface, so its addresses at power-on are the evidence
    a boot that never reached the zone controller leaves behind."""
    iface = "bridge100" if host_os() == "macos" else get_settings().paths.data_bridge
    addrs = [line.strip() for line in iface_addrs(iface).splitlines() if line.strip().startswith("inet")]
    log.info(f"{iface} before power-on: {'; '.join(addrs) or 'absent or no address'}")


def per_node_setup(fleet: Fleet) -> None:
    for idx, node in enumerate(fleet.nodes):
        _setup_one_node(fleet, node, idx)


def _undefine_stale(name: str) -> None:
    if virsh("domstate", name, check=False, capture=True).stdout.strip() == "running":
        virsh("destroy", name, check=False, capture=True)
    virsh("undefine", name, "--nvram", check=False, capture=True)
    stop_sushy_emulator(name)
    purge_ipmi_sim(name)


def _reclaim_stale_uuid(node: Node) -> None:
    """Undefine any prior incarnation of ``node`` that still owns its domain UUID or its name.

    The UUID derives from the stable IPMI MAC, not the node name, so a renamed node
    computes the same UUID and libvirt refuses ``define`` while the old name holds it.
    Only this slot's domains are reclaimed: a sibling's or an untagged one raises ``SlotConflictError``.
    Every ``define`` runs after this, so a domain holding ``node.name`` is checked whatever its UUID.
    """
    owns_name = _require_slot_owned(node.name)
    target_uuid = node_uuid(node.ipmi_mac)
    stale = virsh("domname", target_uuid, check=False, capture=True).stdout.strip()
    if stale and stale != node.name and _require_slot_owned(stale):
        log.info(f"reclaim uuid {target_uuid} from stale domain {stale!r} (renamed node)")
        _undefine_stale(stale)
    holder = virsh("domuuid", node.name, check=False, capture=True).stdout.strip()
    if holder and holder.lower() != target_uuid and owns_name:
        log.info(f"reclaim name {node.name!r} from a stale domain with uuid {holder}")
        _undefine_stale(node.name)


def _setup_one_node(fleet: Fleet, node: Node, idx: int) -> None:
    """Wire one fleet node into libvirt + ipmi_sim + sushy.

    Ordering constraints: ``_reclaim_stale_uuid`` before ``virsh define`` (one-UUID↔
    one-domain); ``define`` before ``start_ipmi_sim`` (chassis hook resolves the domain
    by name); the loopback alias before ``start_ipmi_sim`` (it binds ``{bmc}:623`` on it).

    A ``seed: none`` node is defined but never started here: the BMC-subnet scan is what
    finds it and enrich is what boots it, so power-on stays with the hub.
    """
    s = get_settings()
    ensure_overlay(node)
    ensure_nvram(node)
    bmc = effective_bmc_ip(node, fleet.network.bmc_cidr, idx)
    add_lo0_alias(bmc)

    _reclaim_stale_uuid(node)
    virsh("define", str(s.state.render_dir / "domains" / f"{node.name}.xml"), capture=True)

    log.info(f"ipmi_sim {node.name} on BMC plane {bmc}:623 (lo0 alias, not the VM's data IP)")
    data_ip = effective_node_ip(node, fleet.network.cidr, idx)
    log.info(f"  → {node.name} data plane: ssh root@{data_ip}")
    start_ipmi_sim(node, bmc, effective_console_port(node, idx))

    start_sushy_emulator(node, bmc)

    state = virsh("domstate", node.name, capture=True).stdout.strip()
    if state == "running":
        log.skip(f"{node.name} already running")
    elif not node.seeded_in_hub:
        log.info(f"leave {node.name} powered off (seed=none: the BMC scan finds it, enrich boots it)")
    else:
        log.info(f"power on {node.name} (was {state!r})")
        virsh("start", node.name, capture=True)


def _records_failure(prefix: str):
    """Decorator: on any exception, stamp the reason (incl. a captured ``CalledProcessError``'s
    ``.stderr``, which ``str(e)`` omits) onto fleet-progress.json, then re-raise."""

    def deco(fn):
        @functools.wraps(fn)
        def wrapper(*a, **k):
            try:
                return fn(*a, **k)
            except Exception as e:
                stderr = getattr(e, "stderr", None)
                detail = f"{e}\n{stderr.strip()}" if isinstance(stderr, str) and stderr.strip() else str(e)
                # a bare exit code reads as "fleet up failed: 1" in the control center — useless.
                if not detail.strip() or detail.strip().isdigit():
                    detail = "see the fleet:init log for the failing step"
                progress.error(f"{prefix}: {detail}")
                raise

        return wrapper

    return deco


def bm_preflight(fleet: Fleet | None) -> None:
    bm = fleet.baremetal_raw if fleet is not None else None
    if bm is None:
        sys.exit("the bare-metal plane requires a 'baremetal' block")
    issues: list[str] = []
    if not iface_is_up(bm.iface):
        issues.append(f"uplink iface {bm.iface!r} is not up (ip link set {bm.iface} up)")
    iface_ip = iface_ipv4(bm.iface)
    if iface_ip is None:
        issues.append(f"uplink iface {bm.iface!r} carries no IPv4 address")
    if not shutil.which("docker"):
        issues.append("docker not on PATH (apt install docker.io) — needed for the iPXE bake")
    if issues:
        for i in issues:
            log.error(i)
        raise PreflightError("bare-metal preflight failed: " + "; ".join(issues))
    log.info(f"bare-metal preflight ok — iface {bm.iface} up, iface_ip {iface_ip}, docker present")


class ModeOps:
    def preflight(self, fleet: Fleet | None) -> None:
        raise NotImplementedError

    def init_node(self, fleet: Fleet, name: str, zone: str, device_id: str | None, ordinal: int) -> None:
        raise NotImplementedError

    def up(self, fleet: Fleet) -> None:
        raise NotImplementedError

    def down(self, fleet: Fleet) -> None:
        raise NotImplementedError

    def nuke(self, fleet: Fleet | None) -> None:
        raise NotImplementedError

    @staticmethod
    def node_count(fleet: Fleet) -> int:
        raise NotImplementedError

    @staticmethod
    def init_targets(fleet: Fleet) -> list[tuple[str, str]]:
        raise NotImplementedError


class VmOps(ModeOps):
    def preflight(self, fleet: Fleet | None) -> None:
        preflight(fleet)

    def init_node(self, fleet: Fleet, name: str, zone: str, device_id: str | None, ordinal: int) -> None:
        node = next(n for n in fleet.nodes if n.name == name)
        if device_id:
            log.info(f"warm brokkr-discovery-{device_id}.img for {name} on zone '{zone}' (ordinal {ordinal})")
            prefetch_node_discovery_initrd(node, device_id, ordinal)
        else:
            log.skip(f"skip discovery-initrd prefetch for {name} (no Hub Device row — builds on-demand at boot)")
        if fleet.network.dhcp:
            log.info(f"build generic dhcp iPXE image for {node.arch} (shared; requested for {name})")
        else:
            log.info(f"build per-VM iPXE binary for {name} (zone '{zone}')")
        _build_node_ipxe(fleet, node)

    def up(self, fleet: Fleet) -> None:
        # stamped at the START of a bring-up, not only at READY: TCG is slowest while this still
        # runs, so a reader told at READY is told after the wait the accelerator would explain.
        progress.set(Step.RENDER, started=True, accel=detect_accel(), accel_forced=accel_forced())
        render_xmls()

        progress.set(Step.DAEMONS)
        restarted_nics: list[str] = []
        if host_os() == "macos":
            write_bootptab(fleet)
            # DHCP mode needs the spoke to open raw /dev/bpf sockets for its DHCP replies (revoked on down).
            if fleet.network.dhcp:
                grant_bpf()
            restarted_nics = start_socket_vmnet(fleet)
        else:
            ensure_data_plane_bridge(fleet)

        add_bmc_reject_route(fleet.network.bmc_cidr)
        for idx in range(len(fleet.nodes)):
            add_lo_alias(effective_bmc_ip(fleet.nodes[idx], fleet.network.bmc_cidr, idx))

        _recover_orphaned_nics(restarted_nics)
        _prepare_console_logs(fleet)
        wait_for_spoke(fleet)
        _log_guest_path_addrs()

        progress.set(Step.POWER_ON, total=len(fleet.nodes))
        per_node_setup(fleet)
        _make_console_logs_readable(fleet)

    def down(self, fleet: Fleet) -> None:
        _vm_down(fleet)

    def nuke(self, fleet: Fleet | None) -> None:
        _vm_nuke_extras(fleet)

    @staticmethod
    def node_count(fleet: Fleet) -> int:
        return len(fleet.nodes)

    @staticmethod
    def init_targets(fleet: Fleet) -> list[tuple[str, str]]:
        return [(n.name, n.zone) for n in fleet.nodes]


class BareMetalOps(ModeOps):
    def preflight(self, fleet: Fleet | None) -> None:
        bm_preflight(fleet)

    def init_node(self, fleet: Fleet, name: str, zone: str, device_id: str | None, ordinal: int) -> None:
        node = next(n for n in fleet.bm_nodes if n.name == name)
        if device_id:
            log.info(f"warm brokkr-discovery-{device_id}.img for {name} on zone '{zone}' (ordinal {ordinal})")
            prefetch_node_discovery_initrd(node, device_id, ordinal)
        else:
            log.skip(f"skip discovery-initrd prefetch for {name} (no Hub Device row — builds on-demand at boot)")

    def up(self, fleet: Fleet) -> None:
        log.info(
            f"bare-metal plane — the spoke answers DHCP proxy on "
            f"{fleet.baremetal_raw.iface if fleet.baremetal_raw else '?'} for {len(fleet.bm_nodes)} seeded node(s)"
        )

    def down(self, fleet: Fleet) -> None:  # noqa: ARG002
        log.info("bare-metal plane — nothing to power off (no VMs / BMC daemons of its own)")

    def nuke(self, fleet: Fleet | None) -> None:
        # No live VMs/BMC daemons of our own, but still run the VM sweep: a fleet whose VM plane was
        # turned off can leave orphan libvirt domains + sim VM state behind. The sweep is idempotent,
        # so a two-plane fleet running it once per plane is harmless.
        log.info("bare-metal plane — sweeping any VM-plane leftovers (libvirt domains / sim state)")
        _vm_nuke_extras(fleet)

    @staticmethod
    def node_count(fleet: Fleet) -> int:
        return len(fleet.bm_nodes)

    @staticmethod
    def init_targets(fleet: Fleet) -> list[tuple[str, str]]:
        return [(n.name, n.zone) for n in fleet.bm_nodes]


class FleetOps(ModeOps):
    """Fans every whole-fleet verb out to the planes the rosters carry; per-node verbs route by name."""

    def __init__(self, fleet: Fleet | None) -> None:
        self.planes: list[ModeOps] = []
        if fleet is None or fleet.has_vm:
            self.planes.append(VmOps())
        if fleet is not None and fleet.has_bm:
            self.planes.append(BareMetalOps())

    def preflight(self, fleet: Fleet | None) -> None:
        for p in self.planes:
            p.preflight(fleet)

    def init_node(self, fleet: Fleet, name: str, zone: str, device_id: str | None, ordinal: int) -> None:
        plane: ModeOps = BareMetalOps() if name in fleet.bm_node_names else VmOps()
        plane.init_node(fleet, name, zone, device_id, ordinal)

    def up(self, fleet: Fleet) -> None:
        for p in self.planes:
            p.up(fleet)

    def down(self, fleet: Fleet) -> None:
        for p in reversed(self.planes):
            p.down(fleet)

    def nuke(self, fleet: Fleet | None) -> None:
        for p in self.planes:
            p.nuke(fleet)

    def node_count(self, fleet: Fleet) -> int:
        return sum(p.node_count(fleet) for p in self.planes)

    def init_targets(self, fleet: Fleet) -> list[tuple[str, str]]:
        return [target for p in self.planes for target in p.init_targets(fleet)]


def _ops_for(fleet: Fleet | None) -> ModeOps:
    return FleetOps(fleet)


# ===== cmd_init =====


def _init_step(step: Step, **fields: Any) -> None:
    """Report an init step unless a fleet `up` owns the record: a hub restart runs the init task again
    under the supervised fleet, whose readiness probe reads the record."""
    current = progress.read()
    if current is not None and current.get("phase") == Phase.UP:
        return
    progress.set(step, **fields)


@_records_failure("fleet init failed")
def cmd_init(args: argparse.Namespace) -> int:
    """One-time-per-artifact-version preparation (slow, idempotent; split from cmd_up).

    Ordering constraints: the sim seed precedes ``_node_device_ids`` +
    ``prefetch_node_discovery_initrd`` (the BMC-IP join needs the seeded Device rows);
    discovery-initrd prefetch precedes ``build_ipxe_for_node`` so the artifact is warm.
    """
    del args
    fleet = load_fleet()
    ops = _ops_for(fleet)
    ops.preflight(fleet)
    ensure_sudo_cached()
    ensure_state_dirs()
    wait_for_spoke_on_host(fleet)
    assert_discovery_images_served(fleet)

    _init_step(Step.BUILD_LIVE_IMG, started=True, accel=detect_accel(), accel_forced=accel_forced())
    log.info("build brokkr-live.img")
    live, rebuilt = build_live_initrd()
    log.info(f"  → {'built' if rebuilt else 'up-to-date'} {live} ({live.stat().st_size} bytes)")

    _init_step(Step.BUILD_AGENT_IMG)
    log.info("build bridge-agent.img")
    agent_img, agent_rebuilt = build_bridge_agent_initrd()
    log.info(f"  → {'built' if agent_rebuilt else 'up-to-date'} {agent_img} ({agent_img.stat().st_size} bytes)")

    _init_step(Step.BUILD_GRUB)
    log.info("build grub boot-from-disk binaries (served at /api/chain → /api/grub)")
    build_grub_binaries()

    node_device_ids = _node_device_ids(fleet)
    log.info(f"node → Device.id map: {node_device_ids}")

    targets = ops.init_targets(fleet)
    total = len(targets)
    for i, (name, zone) in enumerate(targets):
        device_id = node_device_ids.get(name)
        ordinal = fleet.zone_port_ordinal(zone)
        _init_step(Step.PREFETCH, label=f"warming discovery image for {name}", node=name, index=i + 1, total=total)
        _init_step(Step.BUILD_IPXE, label=f"per-node init for {name}", node=name, index=i + 1, total=total)
        ops.init_node(fleet, name, zone, device_id, ordinal)

    log.info("fleet init complete")
    return 0


def _node_device_ids(fleet: Fleet) -> dict[str, str]:
    """Map each fleet node's name → ``Hub.Device.id`` UUID, joining by BMC IP.

    Nodes with no matching Hub row are tolerated (omitted from the map) — a decommissioned
    node has no seeded id until re-commissioned; each caller decides how to handle a missing id.
    An empty ``HUB_DATABASE_URL`` means the fleet attaches to a hub on another host, whose
    database is out of reach: the map is empty and the hub commissions every node itself.
    """
    if not get_settings().stores.hub_database_url:
        log.info("no hub database (HUB_DATABASE_URL is empty): no node has a seeded Device id")
        return {}
    name_by_bmc = {effective_bmc_ip(n, fleet.network.bmc_cidr, i): n.name for i, n in enumerate(fleet.nodes)}
    name_by_bmc.update({n.bmc_ip: n.name for n in fleet.bm_nodes})
    all_names = [n.name for n in fleet.nodes if n.seeded_in_hub] + [n.name for n in fleet.bm_nodes]
    devices = HubDB.from_env().get_sim_devices_by_bmc_ips(list(name_by_bmc))
    out: dict[str, str] = {}
    for d in devices:
        name = name_by_bmc.get(d.ipmi_ip)
        if name and d.id:
            out[name] = d.id
    unseeded = [name for name in all_names if name not in out]
    if unseeded:
        log.warn(f"no seeded Hub Device row for {unseeded} (BMC-IP join found nothing)")
    return out


# ===== cmd_up =====


@_records_failure("fleet up failed")
def cmd_up(args: argparse.Namespace) -> int:
    """Bring the fleet online (fast path — assumes ``cmd_init`` already ran).

    Ordering constraints: libvirt up before ``per_node_setup`` (enforced by the
    process-compose DAG, not here); BMC loopback aliases exist before it starts each
    node's ipmi_sim, which binds ``{bmc}:623`` on the alias.

    With ``--supervise`` (the devenv ``fleet`` process), block foreground after bring-up
    and run ``cmd_down`` on SIGTERM/SIGINT; otherwise return once VMs are powered on.
    """
    supervise = getattr(args, "supervise", False)
    fleet = load_fleet()
    ops = _ops_for(fleet)
    ops.preflight(fleet)
    ensure_sudo_cached()
    ensure_state_dirs()

    ops.up(fleet)
    report_accel_degradation(brief=True)
    log.info("fleet up")
    progress.set(Step.READY, total=ops.node_count(fleet), accel=detect_accel(), accel_forced=accel_forced())
    applied.write(fleet)
    if supervise:
        return _supervise()
    return 0


def _supervise() -> int:
    """Block until SIGTERM/SIGINT, then tear the fleet down and exit 0.

    The handler only sets an event — teardown runs once after the wait returns, so a
    repeated signal mid-teardown can't re-enter it.
    """
    import signal
    import threading

    stop = threading.Event()

    def _on_signal(signum: int, _frame: object) -> None:
        log.info(f"fleet supervisor caught {signal.Signals(signum).name} — tearing down")
        progress.set(Step.TEARING_DOWN)
        stop.set()

    signal.signal(signal.SIGTERM, _on_signal)
    signal.signal(signal.SIGINT, _on_signal)
    log.info("fleet supervised — waiting for a shutdown signal (SIGTERM/SIGINT)")
    stop.wait()
    return cmd_down(argparse.Namespace())


def _prepare_console_logs(fleet: Fleet) -> None:
    """Make each VM's serial log readable without sudo before per_node_setup cold-boots.

    qemu reopens (never recreates) the inode with ``append='on'``, so pre-creating it
    0644 as the calling user keeps it readable across reboots. A non-empty log of a
    domain that is not running is rotated to ``<node>.log.1`` first (one generation — the
    previous bring-up's console is the evidence a failed boot leaves behind); a running
    qemu keeps appending to its inode, so that log is truncated in place instead of
    renamed out from under it. Best-effort.
    """
    log_dir = get_settings().state.log_dir
    for node in fleet.nodes:
        path = log_dir / f"{node.name}.log"
        if path.exists() and path.stat().st_size > 0 and _virsh_domstate(node.name) != "running":
            try:
                path.rename(path.with_name(f"{path.name}.1"))
            except OSError:
                pass
        if path.exists():
            sudo_priv("console-prepare", str(path), check=False)
        else:
            try:
                path.touch(mode=0o644)
                path.chmod(0o644)
            except OSError:
                pass


def _make_console_logs_readable(fleet: Fleet) -> None:
    """Re-grant read on each serial log after domains start (Linux fix, best-effort).

    ``qemu:///system`` relabels ``<log>`` to ``root:0600`` at start, overriding the
    0644 pre-create; a post-start ``sudo chmod a+r`` fixes it. No-op on macOS.
    """
    log_dir = get_settings().state.log_dir
    for node in fleet.nodes:
        path = log_dir / f"{node.name}.log"
        if path.exists():
            sudo_priv("console-readable", str(path), check=False)


# ===== cmd_down =====


def hydraos_tagged_domains(tag: str | None = None) -> list[str]:
    """Names of all defined libvirt domains carrying this slot's managed tag.

    ``virsh metadata --uri`` exits 0 with empty output when absent, so presence is
    decided by the marker in stdout — never by exit code (else every domain matches).
    The ``>{tag}<`` framing keeps slot 0's legacy ``brokkr-local`` from substring-matching
    a sibling's ``brokkr-local-s<N>``.
    """
    if tag is None:
        tag = _own_tag()
    out = []
    for name in virsh("list", "--all", "--name", capture=True, check=False).stdout.split():
        if name.strip() and f">{tag}<" in _domain_metadata(name):
            out.append(name)
    return out


def cmd_down(args: argparse.Namespace) -> int:
    """Power the fleet down (domains stay DEFINED; overlays + NVRAM kept)."""
    del args
    fleet = load_fleet()
    _ops_for(fleet).down(fleet)
    progress.set(Step.IDLE)
    return 0


def _normalized_network(cidr: str) -> str | None:
    try:
        return str(ipaddress.ip_network(cidr, strict=False))
    except ValueError:
        return None


def _generation_cidrs(fleet: Fleet | None, prev: applied.AppliedManifest | None, key: str) -> list[str]:
    """``key``'s network (``cidr`` or ``bmc_cidr``) in the current fleet and in the applied manifest,
    normalized and deduplicated. Teardown sweeps both: after a cidr change the host still carries the
    applied generation's aliases, routes and NAT rule. ``_ledgered`` adds every generation the manifest missed."""
    raw = [getattr(fleet.network, key) if fleet else "", prev.network.get(key, "") if prev else ""]
    return list(dict.fromkeys(n for c in raw if c and (n := _normalized_network(c))))


def _generation_aliases(fleet: Fleet | None, prev: applied.AppliedManifest | None) -> list[str]:
    current = [effective_bmc_ip(n, fleet.network.bmc_cidr, i) for i, n in enumerate(fleet.nodes)] if fleet else []
    return list(dict.fromkeys(current + ([n.bmc_ip for n in prev.nodes] if prev else [])))


def _ledgered(ledger: list[host_ledger.LedgerEntry], kind: str) -> list[str]:
    return [e.value for e in ledger if e.kind == kind]


def _ledgered_nat_pairs(ledger: list[host_ledger.LedgerEntry]) -> list[tuple[str, str]]:
    return [(e.bridge, e.value) for e in ledger if e.kind == "bridge-nat" and e.bridge]


def _vm_down(fleet: Fleet | None) -> None:
    """Power the VM plane off and release its BMC-plane bindings for the current and the applied
    generation (see ``_generation_cidrs``)."""
    s = get_settings()
    prev = applied.read()
    if fleet is not None:
        # Power the VMs off FIRST (virsh needs no sudo, so a later ipmi_sim/lo-alias sudo stall can't
        # leave domains running). check=False so a destroy race can't abort teardown; domains stay DEFINED.
        for node in fleet.nodes:
            if not cmd_succeeds(s.paths.virsh_bin, "--connect", s.paths.libvirt_uri, "dominfo", node.name):
                continue
            if not _slot_owns_domain(node.name):
                continue
            if virsh("domstate", node.name, capture=True, check=False).stdout.strip() == "running":
                log.info(f"power off domain {node.name}")
                virsh("destroy", node.name, check=False, capture=True)
        for node in fleet.nodes:
            stop_sushy_emulator(node.name)
            purge_ipmi_sim(node.name)
    ledger = host_ledger.read()
    for ip in dict.fromkeys(_generation_aliases(fleet, prev) + _ledgered(ledger, "lo-alias")):
        remove_lo0_alias(ip)
    for cidr in dict.fromkeys(_generation_cidrs(fleet, prev, "bmc_cidr") + _ledgered(ledger, "bmc-route")):
        remove_bmc_reject_route(cidr)
    if host_os() != "macos":
        # the bridge stays up, so only its current pair keeps its NAT; every retired pair is removed
        current = (s.paths.data_bridge, (_generation_cidrs(fleet, prev, "cidr") or [""])[0])
        for bridge, cidr in _ledgered_nat_pairs(ledger):
            if (bridge, cidr) != current:
                remove_bridge_nat(bridge, cidr)
    if host_os() == "macos":
        remove_bootptab()
        # Revoke unconditionally (not gated on network.dhcp): dhcp may have been flipped off before
        # teardown, so always restore /dev/bpf* ownership. revoke_bpf() is check=False / idempotent.
        revoke_bpf()
        stop_socket_vmnet()
    # Linux: intentionally leave the br-brokkr L2 bridge up; fleet:up re-creates it idempotently
    # anyway, and other checkouts may share it. fleet:nuke deletes it explicitly.
    log.info("fleet down (powered off; domains + overlays preserved)")


# ===== cmd_nuke =====


def cmd_nuke(args: argparse.Namespace) -> int:
    """``cmd_down`` plus delete all per-VM state — overlays, NVRAM, sushy configs, wipe memos.

    Unlike ``cmd_down`` (current nodes only), this also sweeps every orphan — tagged
    domains, ipmi_sim config dirs, sushy procs, BMC-plane lo aliases.
    """
    try:
        _require_libvirt_for_teardown()
    except VirshUnusable as e:
        log.error(f"nuke refused: libvirt is unreachable, so this slot's domains stay defined ({e})")
        return 1
    cmd_down(args)
    fleet = load_fleet()
    _ops_for(fleet).nuke(fleet)
    log.info("nuke complete")
    progress.clear()
    applied.clear()
    return 0


def _vm_nuke_extras(fleet: Fleet | None) -> None:
    s = get_settings()
    prev = applied.read()

    # Orphaned managed domains (removed from the fleet, still defined) — scoped to this
    # slot's tag so a sibling stack's domains are never swept.
    for dom in hydraos_tagged_domains():
        log.info(f"nuke orphaned domain {dom} (removed from fleet, still defined)")
        if virsh("domstate", dom, capture=True, check=False).stdout.strip() == "running":
            virsh("destroy", dom, check=False, capture=True)
        virsh("undefine", dom, "--nvram", check=False, capture=True)

    for pidf in s.state.run_dir.glob("sushy.*.pid"):
        stop_sushy_emulator(pidf.name[len("sushy.") : -len(".pid")])
    for name in ipmi_sim_registered_names():
        log.info(f"purge orphan ipmi_sim {name}")
        purge_ipmi_sim(name)
    ledger = host_ledger.read()
    bmc_cidrs = list(dict.fromkeys(_generation_cidrs(fleet, prev, "bmc_cidr") + _ledgered(ledger, "bmc-route")))
    swept = [ip for cidr in bmc_cidrs for ip in bmc_lo_aliases(cidr)]
    for ip in dict.fromkeys(swept + _ledgered(ledger, "lo-alias")):
        remove_lo_alias(ip)
    for cidr in bmc_cidrs:
        remove_bmc_reject_route(cidr)

    log.info("remove overlays")
    for f in s.state.overlay_root.glob("*.img"):
        f.unlink()
    log.info("remove per-VM EFI NVRAM stores")
    for f in s.state.nvram_root.glob("*.fd"):
        f.unlink()
    log.info("remove per-node sushy configs")
    for f in s.state.sushy_conf_dir.glob("*.conf.py"):
        f.unlink()
    if host_os() != "macos":
        pairs = _ledgered_nat_pairs(ledger)
        for bridge, cidr in pairs:
            remove_bridge_nat(bridge, cidr)
        log.info(f"delete L2 data-plane bridge {s.paths.data_bridge}")
        # pass every generation's CIDR so each NAT MASQUERADE rule is removed too.
        cidrs = list(
            dict.fromkeys(_generation_cidrs(fleet, prev, "cidr") + [c for b, c in pairs if b == s.paths.data_bridge])
        )
        res = sudo_priv("bridge-del", s.paths.data_bridge, *cidrs, check=False, capture=True)
        if res.returncode == 0:
            for cidr in cidrs:
                host_ledger.forget(host_ledger.LedgerEntry("bridge-nat", cidr, s.paths.data_bridge))
        else:
            log_priv_failure("bridge-del", (s.paths.data_bridge, *cidrs), res)


def _seed_hub() -> None:
    """Run the generator-driven SQL hub seed (idempotent). Required after a nuke / before an
    add-node so Hub Device rows match the desired fleet (`_node_device_ids` joins by BMC IP)."""
    seed_script = Path(__file__).resolve().parents[2] / "scripts" / "tasks" / "sql-seed-run.sh"
    run("bash", str(seed_script))


def _withdraw_stale_atoms(desired: Fleet) -> None:
    """Redis half of ``49-device-prune``: drop the bridge atoms of every sim device the seed just
    retired, or the bridge boots a node recreated at that position as its dead predecessor. A kept
    device's ``config:netplan:*`` atom goes too when it carries an address outside the desired data
    cidr or cannot be parsed: the bridge would keep serving an earlier network until its TTL lapses.

    Both sets come from Redis, not the manifest — ``cmd_nuke`` clears the applied manifest before
    seeding (a rebuild that fails past the nuke leaves no record of the old cidr), and a ``seed: none``
    flip at a kept position is not a removed node. A Redis failure only warns: the hub reconciler
    retires the same atoms on its next tick.
    """
    try:
        r = redis.Redis.from_url(get_settings().stores.bridge_redis_url, decode_responses=True)
        try:
            live = live_seeded_atoms(desired)
            retired = scan_retired_sim_devices(r, live)
            if retired:
                log.info(f"withdrawing bridge atoms for {len(retired)} retired device(s)")
            for zone_id, device_id in retired:
                counts = withdraw_device_atoms(r, zone_id, device_id)
                pointers, atoms = counts["pointers_deleted"], counts["atoms_deleted"]
                log.detail(f"{zone_id}:{device_id}: {pointers} pointer(s), {atoms} atom(s)")
            cidr = desired.network.cidr
            for zone_id, device_id in sorted(live):
                stale = stale_netplan_suffixes(r, zone_id, device_id, cidr)
                if stale:
                    log.detail(f"{zone_id}:{device_id}: withdrawing {', '.join(stale)} (not rendered for {cidr})")
                    withdraw_device_atoms(r, zone_id, device_id, suffixes=stale)
        finally:
            r.close()
    except redis.RedisError as error:
        log.warn(f"bridge atom withdrawal skipped ({error}) — the hub reconciler retires them on its next tick")


def _full_rebuild(args: argparse.Namespace, desired: Fleet) -> int:
    cmd_nuke(args)
    _seed_hub()  # nuke→seed→withdraw→init→up — cmd_init's _node_device_ids needs up-to-date Device rows
    _withdraw_stale_atoms(desired)
    rc = cmd_init(args)
    if rc != 0:
        return rc
    return cmd_up(args)


def _compute_plan(desired: Fleet, diff: FleetDiff | None = None) -> tuple[ApplyPlan, FleetDiff]:
    """Classify desired-vs-applied drift into a per-node apply plan, returning plan + diff.

    host_os threads into both the diff (excluding platform-unappliable fields) and the classifier.
    """
    if diff is None:
        diff = applied.diff(desired, applied.read(), host_os())
    return build_apply_plan(diff, host_os()), diff


def _commit_applied(desired: Fleet) -> bool:
    """Persist the applied manifest and clear the apply journal on success; on write failure
    return False and keep the journal for a safe resume, so callers exit non-zero."""
    if not applied.write(desired):
        log.error("failed to persist applied manifest — keeping the apply journal for a safe resume")
        return False
    _journal_clear()
    return True


# the lab's draft preview keys its 400 on this exit; keep it distinct from apply's 1/2/3
PLAN_INVALID_SOURCE_EXIT = 4


def cmd_apply(args: argparse.Namespace) -> int:
    """Apply pending config with minimal per-node ops; full rebuild only on identity shifts.

    ``--plan`` prints the JSON plan and changes nothing; ``--allow-data-loss`` permits
    per-node disk recreate. Source precedence: an explicit ``--source`` wins (conflicts
    with a pinned ``LOCAL_FLEET_PATH`` or a non-file path); else the staged ``fleet.yml``
    is seeded from ``$LOCAL_FLEET_SOURCE`` only when ``LOCAL_FLEET_PATH`` is unpinned.
    """
    source = getattr(args, "source", None)
    # outside the recorded section: the lab dry-runs every save, so a refused draft must not mark the fleet failed
    if getattr(args, "plan", False):
        path = _desired_fleet_path(source)
        try:
            desired = Fleet.model_validate(yaml.safe_load(path.read_text()))
        except ValidationError as exc:
            # the lab maps this exit to a 400 carrying stderr, so stderr is only the schema's reasons
            for err in exc.errors():
                loc = ".".join(str(x) for x in err["loc"])
                msg = err["msg"].removeprefix("Value error, ")
                print(f"{loc}: {msg}" if loc else msg, file=sys.stderr)
            return PLAN_INVALID_SOURCE_EXIT
        plan, _ = _compute_plan(desired)
        print(plan.model_dump_json(by_alias=True))
        return 0
    return _apply(args, source)


@_records_failure("fleet apply failed")
def _apply(args: argparse.Namespace, source: str | None) -> int:
    if source is not None:
        if os.environ.get("LOCAL_FLEET_PATH"):
            raise SystemExit("--source conflicts with LOCAL_FLEET_PATH (both pin the desired topology) — unset one")
        if not Path(source).is_file():
            raise SystemExit(f"--source is not a file: {source}")
        shutil.copyfile(source, get_settings().paths.fleet_path)
    elif not os.environ.get("LOCAL_FLEET_PATH"):
        src = os.environ.get("LOCAL_FLEET_SOURCE")
        if src and Path(src).exists():
            shutil.copyfile(src, get_settings().paths.fleet_path)
    desired = load_fleet()
    if desired is None:
        raise SystemExit("no fleet.yml found — run `task up` first")

    _ops_for(desired).preflight(desired)
    ensure_sudo_cached()
    ensure_state_dirs()

    live_diff = applied.diff(desired, applied.read(), host_os())
    if live_diff.planes_change:
        log.warn(
            f"plane change pending ({live_diff.note}) — route through the lab's fleet-planes-apply op, "
            "not `fleet apply`"
        )
        return 3
    if not desired.has_vm and live_diff.in_sync:
        log.info("bare-metal fleet already in sync")
        return 0 if _commit_applied(desired) else 1
    if desired.has_bm and not live_diff.in_sync:
        log.warn("bare-metal drift pending — the lab converges it (Fleet apply); `fleet apply` does not")
        return 3

    plan, live_diff = _compute_plan(desired, live_diff)
    if plan.fallback_full_rebuild:
        log.warn(f"incremental apply not possible: {plan.reason} — full rebuild")
        return _full_rebuild(args, desired)
    if plan.data_loss and not getattr(args, "allow_data_loss", False):
        raise SystemExit("plan wipes a node disk; re-run with --allow-data-loss or use Fleet rebuild")

    actionable = [i for i in plan.items if i.action != NodeAction.NOOP]
    if not actionable:
        # all-noop plan: verify genuinely in sync before committing — _classify_changed can return
        # NOOP for fields outside the identity/hot/disk sets while the diff still reports drift.
        if not live_diff.in_sync:
            log.warn(
                f"plan is all-noop but fleet is not in sync (severity={live_diff.severity}) — skipping manifest write"
            )
            return 2
        log.info("fleet already in sync")
        # in sync ⇒ no apply in progress ⇒ a leftover journal is stale
        return 0 if _commit_applied(desired) else 1

    if any(i.action == NodeAction.ADD_NODE for i in actionable):
        log.info("seeding hub for add-node")
        _seed_hub()
        _withdraw_stale_atoms(desired)

    render_xmls()
    _refresh_data_network_if_needed(desired, plan)
    desired_digest = applied.fleet_digest(desired)
    done = _journal_read(desired_digest)
    progress.set(Step.POWER_ON, total=len(actionable), accel=detect_accel(), accel_forced=accel_forced())
    for i, item in enumerate(actionable, 1):
        if item.name in done:  # journaled = fully applied; never re-run (a re-run must not re-wipe a node-disk)
            log.skip(f"{item.name} already applied this run")
            continue
        progress.set(Step.POWER_ON, label=item.reason, node=item.name, index=i, total=len(actionable))
        _execute_item(desired, item)
        _journal_add(item.name, desired_digest)

    # the changes hit libvirt; if the manifest doesn't persist, fail (keeping the journal for a
    # resume) so callers don't read exit 0 as a clean apply and clear their drift state.
    if not _commit_applied(desired):
        return 1
    progress.set(Step.READY, total=len(desired.nodes))
    log.info("fleet apply complete")
    return 0


def _desired_fleet_path(source: str | None = None) -> Path:
    """The topology the CLI diffs/applies against — an explicit --source, else the staged fleet.yml."""
    return Path(source) if source else get_settings().paths.fleet_path


def cmd_diff(args: argparse.Namespace) -> int:
    """Print the desired-vs-applied drift as JSON; exit 2 on drift, 0 in-sync."""
    source = getattr(args, "source", None)
    path = _desired_fleet_path(source)
    desired = Fleet.model_validate(yaml.safe_load(path.read_text()))
    result = applied.diff(desired, applied.read(), host_os())
    print(result.model_dump_json(by_alias=True))
    return 0 if result.in_sync else 2


def cmd_ensure_bridge(args: argparse.Namespace) -> int:  # noqa: ARG001
    """Create the flat L2 data-plane bridge ``br-brokkr`` (Linux only)"""
    if host_os() == "macos":
        log.skip("macOS uses socket_vmnet — no L2 data-plane bridge")
        return 0
    fleet = load_fleet()
    if fleet is None:
        raise SystemExit("no fleet.yml found — run `task up` (or fleet:init) first")
    if not fleet.has_vm:
        log.skip("no VM nodes — the bare-metal plane uses a real host NIC, br-brokkr not needed")
        return 0
    ensure_data_plane_bridge(fleet)
    return 0


def cmd_withdraw_atoms(args: argparse.Namespace) -> int:  # noqa: ARG001
    """Withdraw the bridge atoms of devices the staged fleet retired (the lab's rebuild under its anchor)"""
    desired = load_fleet()
    if desired is None:
        raise SystemExit("no fleet.yml found — run `task up` (or fleet:init) first")
    _withdraw_stale_atoms(desired)
    return 0


def cmd_node(args: argparse.Namespace) -> int:
    """Run one per-node lifecycle verb (VM nodes only)."""
    fleet = load_fleet()
    if fleet is None:
        raise SystemExit("no fleet.yml found — run `task up` (or fleet:init) first")
    if args.node in fleet.bm_node_names:
        raise SystemExit("node verbs drive VM nodes only — bare-metal power routes via the lab's redfish op")
    idx = resolve_index(args.node, fleet)
    return run_node_verb(fleet, idx, args.verb, as_json=args.json, purge=getattr(args, "purge", False))


def cmd_verify(args: argparse.Namespace) -> int:
    """Verify the applied fleet's live daemons/domains; ``--heal`` repairs healable findings."""
    fleet = load_fleet()
    manifest = applied.read()
    source = getattr(args, "source", None)
    desired = Fleet.model_validate(yaml.safe_load(Path(source).read_text())) if source else None
    return run_verify(
        fleet,
        manifest,
        heal=args.heal,
        as_json=args.json,
        probe_budget_seconds=args.probe_budget_seconds,
        desired=desired,
    )


def cmd_sweep_host(args: argparse.Namespace) -> int:
    """List the sim host state no registered slot owns — loopback /32 aliases, reject routes and
    bridge-nat rules outside every slot's bindings and in no slot's ledger — and with ``--yes`` remove it.

    Refuses when the stack registry cannot be read or any registered slot has no readable manifest: that
    slot's live state would otherwise fall back to its default bindings and read as unowned. Exits 0 when
    the listing or every removal succeeded, 1 on a refusal or a failed delete."""
    slots = verify._registered_slots()
    if slots is None:
        log.error(f"refusing to sweep: the stack registry at {verify._registry_dir()} cannot be read")
        return 1
    bindings = [verify._slot_bindings(slot) for slot in sorted(set(slots))]
    unread = [f"slot {b.slot}" for b in bindings if not b.manifest_present]
    if unread:
        log.error(
            f"refusing to sweep: {', '.join(unread)} has no readable applied manifest, so its live state "
            "would read as unowned — bring it up or release it first"
        )
        return 1
    if args.yes:
        ensure_sudo_cached()
    rules = nat_rules() if host_os() != "macos" else []
    if rules is None:
        log.warn("NAT rules not listed: sudo -n refused the helper's nat-list — re-run after `sudo -v`")
    live = verify.LiveState(lo_aliases=lo_aliases(), reject_routes=reject_routes(), nat_rules=rules)
    _, unowned = verify.split_by_owner(verify.stale_host_entries(live, bindings), [], bindings)
    deletes = _sweep_deletes(unowned)
    if not deletes:
        log.success("no unowned sim host state")
        return 0
    for verb, *verb_args in deletes:
        log.info(f"unowned: {verb} {' '.join(verb_args)}")
    if not args.yes:
        log.info("dry run — re-run with --yes (task sim:host:sweep -- --yes) to remove them")
        return 0
    failed = False
    for verb, *verb_args in deletes:
        res = sudo_priv(verb, *verb_args, check=False, capture=True)
        if res.returncode != 0:
            log_priv_failure(verb, tuple(verb_args), res)
            failed = True
    return 1 if failed else 0


def _sweep_deletes(unowned: verify.StaleEntries) -> list[tuple[str, ...]]:
    """The sim-priv delete for each unowned entry, keyed to the verb that installed its shape."""
    return [
        *(("lo-del", ip) for ip in unowned.aliases),
        *(("bmc-route-del", cidr) for cidr in unowned.routes),
        *(("nat-del", bridge, cidr) for bridge, cidr in verify.nat_del_pairs(unowned.rules)),
        *(("bridge-del", r.bridge) for r in unowned.rules if r.shape == "forward-related" and r.bridge),
    ]


# ===== CLI =====

# exit-code ladder: 0 ok, 1 failure, 2 drift, 3 deferred to the lab (cmd_apply), and this one, which the
# lab reads as a refused fleet document. 3 is taken, so a refusal can never read as deferred bare-metal drift.
INVALID_DOCUMENT_EXIT = 4


def _validation_reason(exc: ValidationError) -> str:
    """One clause per pydantic error, led by its dotted field path. Inputs stay out of it, so a rejected
    credential is never echoed back."""
    clauses = []
    for err in exc.errors(include_url=False, include_input=False):
        loc = ".".join(str(part) for part in err["loc"])
        msg = err["msg"].removeprefix("Value error, ")
        clauses.append(f"{loc}: {msg}" if loc else msg)
    return "; ".join(clauses)


def main() -> int:
    p = argparse.ArgumentParser(prog="python -m local.fleet")
    sub = p.add_subparsers(dest="cmd", required=True)

    p_init = sub.add_parser(
        "init",
        help="warm bridge cache + build brokkr-live.img + build per-VM iPXE binaries. Slow, idempotent.",
    )
    p_init.set_defaults(func=cmd_init)

    p_up = sub.add_parser(
        "up",
        help="render XMLs + start daemons + start ipmi_sim/sushy per node. Assumes `init` has run.",
    )
    p_up.add_argument(
        "--supervise",
        action="store_true",
        help="after bring-up, stay foreground and run `down` on SIGTERM/SIGINT (the devenv fleet process uses this).",
    )
    p_up.set_defaults(func=cmd_up)

    p_down = sub.add_parser("down", help="stop BMCs and undefine domains (overlays preserved)")
    p_down.set_defaults(func=cmd_down)

    p_nuke = sub.add_parser("nuke", help="fleet down + delete overlays")
    p_nuke.set_defaults(func=cmd_nuke)

    p_bridge = sub.add_parser(
        "ensure-bridge",
        help="create the flat L2 data-plane bridge br-brokkr (Linux; macOS no-op). Idempotent.",
    )
    p_bridge.set_defaults(func=cmd_ensure_bridge)

    p_withdraw = sub.add_parser(
        "withdraw-atoms",
        help="withdraw the bridge atoms of devices the staged fleet retired (Redis cleanup of a full rebuild)",
    )
    p_withdraw.set_defaults(func=cmd_withdraw_atoms)

    p_diff = sub.add_parser("diff", help="print desired-vs-applied drift JSON (exit 2 on drift)")
    p_diff.add_argument("--source", default=None, help="desired topology path (default: staged fleet.yml)")
    p_diff.set_defaults(func=cmd_diff)

    p_apply = sub.add_parser(
        "apply",
        help=(
            "apply pending config with minimal ops (falls back to full rebuild);"
            " exit 2 if all-noop with unresolved drift"
        ),
    )
    p_apply.add_argument(
        "--plan",
        action="store_true",
        help="print the classified plan as JSON and exit; exit 4 with the schema's reasons if the source is invalid",
    )
    p_apply.add_argument("--allow-data-loss", action="store_true", help="permit per-node disk recreate")
    p_apply.add_argument(
        "--source", default=None, help="desired topology path for --plan and apply (default: staged fleet.yml)"
    )
    p_apply.set_defaults(func=cmd_apply)

    p_node = sub.add_parser("node", help="per-node lifecycle verbs: up | down | restart | undefine (VM nodes only)")
    node_sub = p_node.add_subparsers(dest="verb", required=True)
    node_verbs = {
        "up": "render + wire one node into libvirt/ipmi_sim/sushy and power it on",
        "down": "power one node off and stop its BMC daemons (domain + overlays preserved)",
        "restart": "power-cycle one node (destroy if running, then full per-node setup)",
        "undefine": (
            "tear one node down and undefine its domain (overlays preserved unless --purge); "
            "the applied manifest is untouched — restore with `node up`"
        ),
    }
    for verb, verb_help in node_verbs.items():
        p_verb = node_sub.add_parser(verb, help=verb_help)
        p_verb.add_argument("node", help="node name or index")
        p_verb.add_argument("--json", action="store_true", help="print a NodeOpResult JSON envelope to stdout")
        if verb == "undefine":
            p_verb.add_argument(
                "--purge", action="store_true", help="also delete the node's overlays/NVRAM/sushy config"
            )
        p_verb.set_defaults(func=cmd_node)

    p_verify = sub.add_parser(
        "verify",
        help="check the applied fleet's live domains/BMC daemons and machines; --heal repairs healable findings",
    )
    p_verify.add_argument("--heal", action="store_true", help="repair healable findings, then re-verify")
    p_verify.add_argument("--json", action="store_true", help="print a FleetVerifyReport JSON envelope to stdout")
    p_verify.add_argument(
        "--probe-budget-seconds",
        type=float,
        default=DEFAULT_PROBE_BUDGET_SECONDS,
        help="stop dialling bare-metal BMCs after this many seconds so the report still prints (default: %(default)s)",
    )
    p_verify.add_argument(
        "--source", default=None, help="desired topology --heal refuses on drift against (default: staged fleet.yml)"
    )
    p_verify.set_defaults(func=cmd_verify)

    p_sweep = sub.add_parser(
        "sweep-host",
        help="list sim host state (loopback aliases, reject routes, NAT rules) no registered slot owns; "
        "--yes removes it",
    )
    p_sweep.add_argument("--yes", action="store_true", help="remove the listed entries (default: list only)")
    p_sweep.set_defaults(func=cmd_sweep_host)

    args = p.parse_args()
    try:
        return args.func(args)
    except PreflightError:
        # preflight/bm_preflight already logged each issue; re-emitting the joined string reads as
        # a third, distinct error. The handler exists to suppress the traceback.
        return 1
    except ValidationError as e:
        # only the fleet document is a refusal; a settings error is a broken install and keeps its traceback
        if e.title != Fleet.__name__:
            raise
        print(json.dumps({"error": _validation_reason(e)}))
        return INVALID_DOCUMENT_EXIT


if __name__ == "__main__":
    sys.exit(main())
