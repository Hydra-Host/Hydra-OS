from __future__ import annotations

import subprocess

import pytest
import yaml
from click.testing import CliRunner
from local import host_os as host_os_mod
from local import progress, status
from local.progress import Step
from local.status import _ipmi_sim_status, _virsh_domstate, bringup_ready, fleet_ready

_NETWORK = {"name": "hydraos-net", "cidr": "192.168.200.0/24", "domain": "sim.local", "bmc_cidr": "192.168.105.0/24"}
_DEFAULTS = {"cpus": 2, "memory_mb": 4096, "disk_gb": 40, "arch": "x86_64"}

_VM_FLEET = {
    "network": _NETWORK,
    "defaults": _DEFAULTS,
    "nodes": [{"name": "gpu-1", "ipmi_mac": "52:54:00:bc:00:01", "data_mac": "52:54:00:da:00:01"}],
}

_MIXED_FLEET = {
    **_VM_FLEET,
    "nodes": [
        *_VM_FLEET["nodes"],
        {"name": "disc-1", "ipmi_mac": "52:54:00:bc:00:02", "data_mac": "52:54:00:da:00:02", "seed": "none"},
    ],
}

_BM_FLEET = {
    "network": _NETWORK,
    "defaults": _DEFAULTS,
    "nodes": [],
    "baremetal": {
        "iface": "eno1",
        "iface_ip": "10.0.0.5",
        "arch": "amd64",
        "nodes": [
            {"name": "bm-1", "pxe_mac": "00:00:5e:00:53:a1", "bmc_ip": "10.0.0.20", "bmc_mac": "00:00:5e:00:53:c1"}
        ],
    },
}


@pytest.fixture
def run_status(tmp_path, monkeypatch):
    monkeypatch.setenv("LOCAL_STATE", str(tmp_path / "state"))
    monkeypatch.setattr(status, "_virsh_domstate", lambda _n: "running")
    monkeypatch.setattr(status, "_ipmi_sim_status", lambda _n: "running")
    monkeypatch.setattr(status, "_sushy_running", lambda _n: "running")
    monkeypatch.setattr(status, "_bmc_reachable", lambda *a, **k: True)
    monkeypatch.setattr(status.process_utils, "iface_ipv4", lambda _i: "10.0.0.5")
    monkeypatch.setattr("local.ipxe_build._stamped_chain_url", lambda: None)

    def _run(fleet_dict, *args):
        path = tmp_path / "fleet.yml"
        path.write_text(yaml.safe_dump(fleet_dict))
        return CliRunner().invoke(status.main, ["--fleet", str(path), *args])

    return _run


@pytest.fixture
def tcg(monkeypatch):
    monkeypatch.setattr(host_os_mod, "detect_accel", lambda: "tcg")


def test_accel_footer_is_absent_under_hardware_acceleration(monkeypatch):
    monkeypatch.setattr(host_os_mod, "detect_accel", lambda: "kvm")
    assert status._accel_footer() is None


def test_accel_footer_names_tcg(tcg):
    assert "TCG software emulation" in status._accel_footer()


def test_vm_table_emits_the_tcg_footer(run_status, tcg):
    assert "TCG software emulation" in run_status(_VM_FLEET).output


def test_baremetal_table_emits_the_tcg_footer(run_status, tcg):
    assert "TCG software emulation" in run_status(_BM_FLEET).output


def test_vm_ready_check_emits_no_footer(run_status, tcg):
    assert "TCG software emulation" not in run_status(_VM_FLEET, "--ready").output


def test_baremetal_ready_check_emits_no_footer(run_status, tcg):
    assert "TCG software emulation" not in run_status(_BM_FLEET, "--ready").output


def test_vm_table_has_no_footer_under_kvm(run_status, monkeypatch):
    monkeypatch.setattr(host_os_mod, "detect_accel", lambda: "kvm")
    assert "TCG software emulation" not in run_status(_VM_FLEET).output


def test_two_plane_fleet_prints_both_tables(run_status):
    out = run_status({**_BM_FLEET, "nodes": _VM_FLEET["nodes"]}).output
    assert "local fleet status" in out
    assert "bare-metal fleet status" in out


def test_vm_only_fleet_prints_no_bare_metal_table(run_status):
    assert "bare-metal fleet status" not in run_status(_VM_FLEET).output


def test_bare_metal_only_fleet_prints_no_vm_table(run_status):
    assert "local fleet status" not in run_status(_BM_FLEET).output


def test_two_plane_running_check_needs_both_planes(run_status, monkeypatch):
    monkeypatch.setattr(status, "bm_ready", lambda fleet, manifest: False)
    assert run_status({**_BM_FLEET, "nodes": _VM_FLEET["nodes"]}, "--running").exit_code == 1
    monkeypatch.setattr(status, "bm_ready", lambda fleet, manifest: True)
    assert run_status({**_BM_FLEET, "nodes": _VM_FLEET["nodes"]}, "--running").exit_code == 0


def _domstate_off(*names: str):
    return lambda name: "shut off" if name in names else "running"


def test_ready_reads_the_bring_up_record_not_domain_power(run_status, monkeypatch):
    monkeypatch.setattr(status, "_virsh_domstate", _domstate_off("disc-1"))
    progress.set(Step.READY, total=2, started=True)

    assert run_status(_MIXED_FLEET, "--ready").exit_code == 0


def test_ready_ignores_a_seeded_node_that_is_off(run_status, monkeypatch):
    monkeypatch.setattr(status, "_virsh_domstate", _domstate_off("gpu-1"))
    progress.set(Step.READY, total=1, started=True)

    assert run_status(_VM_FLEET, "--ready").exit_code == 0


def test_not_ready_when_the_bring_up_recorded_an_error(run_status):
    progress.set(Step.READY, total=1, started=True)
    progress.error("fleet up failed: socket_vmnet owner exited")

    assert run_status(_VM_FLEET, "--ready").exit_code == 1


def test_not_ready_while_the_bring_up_is_still_powering_on(run_status):
    progress.set(Step.POWER_ON, total=1, started=True)

    assert run_status(_VM_FLEET, "--ready").exit_code == 1


def test_not_ready_without_a_progress_record(run_status):
    assert run_status(_VM_FLEET, "--ready").exit_code == 1


def test_running_fails_with_a_seeded_node_off(run_status, monkeypatch):
    monkeypatch.setattr(status, "_virsh_domstate", _domstate_off("gpu-1"))

    assert run_status(_MIXED_FLEET, "--running").exit_code == 1


def test_running_ignores_a_dormant_node_that_is_off(run_status, monkeypatch):
    monkeypatch.setattr(status, "_virsh_domstate", _domstate_off("disc-1"))

    assert run_status(_MIXED_FLEET, "--running").exit_code == 0


def test_ready_and_running_together_need_both(run_status, monkeypatch):
    monkeypatch.setattr(status, "_virsh_domstate", _domstate_off("gpu-1"))
    progress.set(Step.READY, total=2, started=True)

    assert run_status(_MIXED_FLEET, "--ready").exit_code == 0
    assert run_status(_MIXED_FLEET, "--ready", "--running").exit_code == 1


def test_bringup_ready_on_a_completed_record():
    assert bringup_ready({"phase": "up", "step": "ready", "error": None}) is True


def test_bringup_not_ready_on_an_error():
    assert bringup_ready({"phase": "up", "step": "ready", "error": "boom"}) is False


def test_bringup_not_ready_mid_bring_up_or_torn_down():
    assert bringup_ready({"phase": "up", "step": "power-on", "error": None}) is False
    assert bringup_ready({"phase": "down", "step": "idle", "error": None}) is False


def test_bringup_not_ready_without_a_record():
    assert bringup_ready(None) is False


def _completed(returncode: int, stdout: str = "", stderr: str = "") -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess(args=[], returncode=returncode, stdout=stdout, stderr=stderr)


def test_ready_when_all_domains_running():
    states = {"gpu-1": "running", "gpu-2": "running"}
    assert fleet_ready(["gpu-1", "gpu-2"], states.__getitem__) is True


def test_not_ready_when_any_domain_not_running():
    states = {"gpu-1": "running", "gpu-2": "shut off"}
    assert fleet_ready(["gpu-1", "gpu-2"], states.__getitem__) is False


def test_not_ready_when_domain_undefined():
    assert fleet_ready(["gpu-1"], lambda _name: "undefined") is False


def test_vacuously_ready_with_no_nodes():
    assert fleet_ready([], lambda _name: "running") is True


def test_virsh_domstate_uses_wrapper(monkeypatch):
    calls = {}

    def fake_virsh(*args, **kw):
        calls["args"] = args
        calls["kw"] = kw
        return _completed(0, stdout="running\n")

    monkeypatch.setattr(status.process_utils, "virsh", fake_virsh)
    assert _virsh_domstate("gpu-1") == "running"
    assert calls["args"] == ("domstate", "gpu-1")
    assert calls["kw"]["capture"] is True
    assert calls["kw"]["check"] is False


def test_virsh_domstate_undefined_only_when_the_domain_is_absent_from_list(monkeypatch):
    def fake_virsh(*args, **kw):
        if args[0] == "list":
            return _completed(0, stdout="gpu-2\n")
        return _completed(1, stderr="error: failed to get domain 'gpu-1'")

    monkeypatch.setattr(status.process_utils, "virsh", fake_virsh)
    assert _virsh_domstate("gpu-1") == "undefined"


def test_virsh_domstate_raises_on_a_loader_failure(monkeypatch):
    loader = "virsh: /lib/libvirt.so.0: version LIBVIRT_PRIVATE_12.0.0 not found"
    monkeypatch.setattr(status.process_utils, "virsh", lambda *a, **k: _completed(127, stderr=loader))
    with pytest.raises(status.process_utils.VirshUnusable) as exc:
        _virsh_domstate("gpu-1")
    assert "version LIBVIRT_PRIVATE_12.0.0 not found" in exc.value.stderr


def test_running_check_reports_an_unusable_virsh_and_exits_1(run_status, monkeypatch):
    def unusable(_name):
        raise status.process_utils.VirshUnusable("libvirt.so.0: version not found")

    monkeypatch.setattr(status, "_virsh_domstate", unusable)
    result = run_status(_VM_FLEET, "--running")
    assert result.exit_code == 1
    assert "libvirt.so.0: version not found" in result.output


def test_status_table_reports_an_unusable_virsh_and_exits_1(run_status, monkeypatch):
    def unusable(_name):
        raise status.process_utils.VirshUnusable("libvirt.so.0: version not found")

    monkeypatch.setattr(status, "_virsh_domstate", unusable)
    result = run_status(_VM_FLEET)
    assert result.exit_code == 1
    assert "libvirt.so.0: version not found" in result.output


def test_ipmi_sim_status_running(monkeypatch):
    from local import daemons

    monkeypatch.setattr(daemons, "ipmi_sim_running", lambda name: True)
    assert _ipmi_sim_status("gpu-1") == "running"


def test_ipmi_sim_status_stopped(monkeypatch):
    from local import daemons

    monkeypatch.setattr(daemons, "ipmi_sim_running", lambda name: False)
    assert _ipmi_sim_status("gpu-1") == "stopped"
