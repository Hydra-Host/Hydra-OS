"""Subprocess + process wrappers used throughout local. Pure stdlib; sits at the bottom of the
import graph so daemons, prefetch, initrd, and the orchestrator share these without cycles."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from collections import deque
from pathlib import Path

from local.config import get_settings
from local.derived import managed_tag_for_slot
from local.host_names import DOMAIN_NS, LEGACY_DOMAIN_NS, LEGACY_MANAGED_TAG, slot_name
from local.logger import log

# Bare command names handed to sudo() resolve against these system dirs (not the user's PATH) so
# they hit the absolute paths the sudoers allowlist pins — replacing a global secure_path drop-in.
_SUDO_PATH = "/usr/bin:/bin:/usr/sbin:/sbin"


def run(*cmd, check: bool = True, capture: bool = False, **kw) -> subprocess.CompletedProcess:
    """Run a subprocess; raise ``CalledProcessError`` on failure unless ``check=False``. Tokens are
    stringified before exec; ``**kw`` is forwarded to :func:`subprocess.run`."""
    cmd_s = [str(c) for c in cmd]
    if capture:
        return subprocess.run(cmd_s, check=check, capture_output=True, text=True, **kw)
    return subprocess.run(cmd_s, check=check, **kw)


def run_streamed(*cmd, prefix: str = "", check: bool = True, tail_lines: int = 60, **kw) -> subprocess.CompletedProcess:
    """Run a subprocess, teeing merged stdout+stderr to our stdout line-by-line so a slow build is
    observable live. Flushes per line (``fleet:init`` runs without PYTHONUNBUFFERED); keeps the last
    ``tail_lines`` for the failure message."""
    cmd_s = [str(c) for c in cmd]
    tail: deque[str] = deque(maxlen=tail_lines)
    sys.stdout.flush()
    proc = subprocess.Popen(cmd_s, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1, **kw)
    if proc.stdout is not None:
        for line in proc.stdout:
            sys.stdout.write(f"{prefix}{line}" if prefix else line)
            sys.stdout.flush()
            tail.append(line)
    rc = proc.wait()
    if check and rc != 0:
        raise subprocess.CalledProcessError(rc, cmd_s, output="".join(tail))
    return subprocess.CompletedProcess(cmd_s, rc, stdout="".join(tail), stderr="")


def cmd_succeeds(*cmd) -> bool:
    """Return True iff the command exits 0. Output is suppressed."""
    return run(*cmd, check=False, capture=True).returncode == 0


def iface_ipv4(iface: str) -> str | None:
    res = run("ip", "-j", "addr", "show", "dev", iface, capture=True, check=False)
    if res.returncode != 0:
        return None
    try:
        entries = json.loads(res.stdout)
    except (ValueError, TypeError):
        return None
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        for addr in entry.get("addr_info", []):
            if isinstance(addr, dict) and addr.get("family") == "inet" and addr.get("local"):
                return addr["local"]
    return None


def iface_is_up(iface: str) -> bool:
    res = run("ip", "-j", "addr", "show", "dev", iface, capture=True, check=False)
    if res.returncode != 0:
        return False
    try:
        entries = json.loads(res.stdout)
    except (ValueError, TypeError):
        return False
    for entry in entries:
        if isinstance(entry, dict) and (entry.get("operstate") == "UP" or "UP" in (entry.get("flags") or [])):
            return True
    return False


class DockerUnavailableError(RuntimeError):
    """Docker isn't installed, or its daemon isn't running."""


def ensure_docker_running() -> None:
    """Fail fast with an actionable message when Docker isn't usable. The grub + iPXE binaries build
    in a linux/amd64 container; without Docker running that dies as an opaque ``exit status 125``."""
    if shutil.which("docker") is None:
        raise DockerUnavailableError(
            "Docker is required to build the boot binaries but isn't installed. "
            "Install Docker (Docker Desktop on macOS, the docker engine on Linux), start it, then retry."
        )
    try:
        running = run("docker", "info", check=False, capture=True, timeout=20).returncode == 0
    except (subprocess.TimeoutExpired, OSError):
        running = False
    if not running:
        raise DockerUnavailableError(
            "Docker is installed but the daemon isn't running (needed to build the boot binaries). "
            "Start Docker (Docker Desktop on macOS, or `sudo systemctl start docker` on Linux), "
            "wait until it's ready, then retry."
        )


class DockerBuildxMissingError(DockerUnavailableError):
    """The docker CLI is present but the buildx plugin is not."""


def ensure_docker_buildx() -> None:
    """Fail fast when the buildx plugin is absent. It ships as a separate package from the engine on
    every distribution, so a working ``docker`` says nothing about it."""
    try:
        present = run("docker", "buildx", "version", check=False, capture=True, timeout=20).returncode == 0
    except (subprocess.TimeoutExpired, OSError):
        present = False
    if not present:
        raise DockerBuildxMissingError(
            "Docker is running but the buildx plugin isn't installed (the boot binaries build with "
            "`docker buildx build -o type=local`, which the classic builder can't do). Install it: "
            "`sudo apt-get install docker-buildx` (or docker-buildx-plugin), `sudo dnf install moby-buildx`, "
            "`sudo pacman -S docker-buildx` — or re-run `bash apps/local-sim/provisioning/bootstrap.sh`."
        )


class VirshUnusable(RuntimeError):
    """virsh itself failed (a loader error, a refused socket), so no domain state can be read."""

    def __init__(self, stderr: str) -> None:
        self.stderr = stderr.strip()
        super().__init__(f"virsh is unusable: {self.stderr or 'no stderr'}")


def virsh(*args, check: bool = True, capture: bool = False) -> subprocess.CompletedProcess:
    """Run ``<paths.virsh_bin> --connect <libvirt_uri> <args>``."""
    paths = get_settings().paths
    return run(paths.virsh_bin, "--connect", paths.libvirt_uri, *args, check=check, capture=capture)


class SlotConflictError(RuntimeError):
    """A libvirt domain this stack needs belongs to another stack slot, or to none.

    A ``RuntimeError`` so ``_records_failure`` stamps it on fleet-progress.json.
    """

    def __init__(self, domain: str, owner_tag: str, own_tag: str) -> None:
        owner = owner_tag or "untagged"
        super().__init__(
            f"libvirt domain {domain!r} belongs to {owner}, not this stack ({own_tag}); "
            "rename the node or remove that domain from the stack that owns it"
        )
        self.domain = domain
        self.owner_tag = owner_tag


def _own_tags() -> tuple[str, str]:
    """This slot's managed tag under its current and its pre-rebrand name: a domain carrying either is ours."""
    slot = get_settings().sim.slot
    return managed_tag_for_slot(slot), slot_name(LEGACY_MANAGED_TAG, slot)


def _domain_metadata(name: str) -> str:
    """The domain's sim metadata element (templates/domain.xml.j2), read under the current namespace
    first and the pre-rebrand one second; '' when it carries neither."""
    for ns in (DOMAIN_NS, LEGACY_DOMAIN_NS):
        out = virsh("metadata", name, "--uri", ns, capture=True, check=False).stdout
        if out.strip():
            return out
    return ""


def _domain_tag(name: str) -> str | None:
    """None when no domain has this name, '' when it is untagged, else its managed tag."""
    if not virsh("domuuid", name, check=False, capture=True).stdout.strip():
        return None
    match = re.search(r">([^<>]+)<", _domain_metadata(name))
    return match.group(1).strip() if match else ""


def _require_slot_owned(name: str) -> bool:
    """True when this slot tags ``name``, False when no such domain exists; any other owner raises.

    Every destroy or undefine of a domain by name checks this first: a stack slot shares the
    host's libvirt with its siblings, and a legacy bare node name can match a sibling's domain."""
    tag = _domain_tag(name)
    if tag is None:
        return False
    own = _own_tags()
    if tag not in own:
        raise SlotConflictError(name, tag, own[0])
    return True


def _slot_owns_domain(name: str) -> bool:
    """``_require_slot_owned`` for the down paths, which leave another owner's domain alone instead of failing."""
    try:
        return _require_slot_owned(name)
    except SlotConflictError as e:
        log.skip(f"leave the libvirt domain alone: {e}")
        return False


def sudo(*cmd, check: bool = True, capture: bool = False) -> subprocess.CompletedProcess:
    """Run a command under ``sudo`` (using the cache from :func:`ensure_sudo_cached`). A bare command
    name is resolved to its absolute path under :data:`_SUDO_PATH` to match the absolute-path sudoers allowlist."""
    resolved = shutil.which(str(cmd[0]), path=_SUDO_PATH)
    if resolved:
        cmd = (resolved, *cmd[1:])
    return run("sudo", *cmd, check=check, capture=capture)


def sudo_priv(verb: str, *args, check: bool = True, capture: bool = False) -> subprocess.CompletedProcess:
    """Run a verb of the privileged sim helper (``hydraos-sim-priv``) under sudo — the single root
    entry point for scoped privileged ops. It validates every argument in code, so the sudoers drop-in
    needs no argument wildcards (sudo-rs-safe)."""
    return sudo(str(get_settings().paths.sim_priv_bin), verb, *args, check=check, capture=capture)


def ensure_sudo_cached() -> None:
    """Prompt once for sudo so per-op invocations don't interrupt the flow (subsequent ``sudo`` calls
    within ``timestamp_timeout`` don't prompt). Probes the helper's ``noop`` verb rather than the
    allowlisted ``/usr/bin/true``: a sibling checkout's drop-in allowlists that too, so it would
    report passwordless while this checkout's own helper path is unauthorised."""
    if not cmd_succeeds("sudo", "-n", str(get_settings().paths.sim_priv_bin), "noop"):
        log.info("requesting sudo (for socket_vmnet, ipmi_sim, lo0 aliases)")
        run("sudo", "-v")


def _read_pid(pidfile: Path) -> int | None:
    """Return the int PID in ``pidfile``, or None if absent / malformed."""
    try:
        return int(pidfile.read_text().strip())
    except (FileNotFoundError, ValueError):
        return None


def _proc_alive(pid: int) -> bool:
    """Return True if a process with that PID exists. PermissionError counts as alive — the process
    exists, we just can't signal it (e.g. user-context Python checking the root-owned ipmi_sim)."""
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
