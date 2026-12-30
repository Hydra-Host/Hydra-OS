import stat
import subprocess
from types import SimpleNamespace

import local.config as cfg
import local.fleet as fleet_mod
import local.network as network_mod
import local.process_utils as process_utils
import pytest
from local.fleet import resolve_index
from local.schema import Fleet

_FLEET = {
    "network": {
        "name": "hydraos-net",
        "cidr": "192.168.200.0/24",
        "domain": "sim.local",
        "bmc_cidr": "192.168.105.0/24",
    },
    "nodes": [
        {"name": "gpu-1", "ipmi_mac": "52:54:00:bc:00:01", "data_mac": "52:54:00:da:00:01"},
        {"name": "gpu-2", "ipmi_mac": "52:54:00:bc:00:02", "data_mac": "52:54:00:da:00:02"},
    ],
}


def _fleet() -> Fleet:
    return Fleet.model_validate(_FLEET)


def test_numeric_in_range():
    assert resolve_index("1", _fleet()) == 1


def test_numeric_out_of_range_exits_cleanly():
    with pytest.raises(SystemExit) as exc:
        resolve_index("5", _fleet())
    assert "out of range" in str(exc.value)


def test_name_match():
    assert resolve_index("gpu-2", _fleet()) == 1


def test_unknown_name_exits():
    with pytest.raises(SystemExit) as exc:
        resolve_index("nope", _fleet())
    assert "unknown node" in str(exc.value)


def test_none_fleet_exits():
    with pytest.raises(SystemExit) as exc:
        resolve_index("0", None)
    assert "no fleet.yml" in str(exc.value)


@pytest.fixture
def console_logs(monkeypatch, tmp_path):
    monkeypatch.setenv("LOCAL_STATE", str(tmp_path))
    cfg.get_settings.cache_clear()
    log_dir = cfg.get_settings().state.log_dir
    log_dir.mkdir(parents=True, exist_ok=True)
    calls: list[tuple] = []
    monkeypatch.setattr(fleet_mod, "sudo_priv", lambda *a, **k: calls.append(a))
    return SimpleNamespace(dir=log_dir, priv_calls=calls)


def test_prepare_console_logs_rotates_a_stopped_nodes_log(monkeypatch, console_logs):
    monkeypatch.setattr(fleet_mod, "_virsh_domstate", lambda name: "shut off")
    (console_logs.dir / "gpu-1.log").write_text("previous boot\n")

    fleet_mod._prepare_console_logs(_fleet())

    assert (console_logs.dir / "gpu-1.log.1").read_text() == "previous boot\n"
    fresh = console_logs.dir / "gpu-1.log"
    assert fresh.read_text() == ""
    assert stat.S_IMODE(fresh.stat().st_mode) == 0o644
    assert console_logs.priv_calls == []


def test_prepare_console_logs_keeps_one_rotated_generation(monkeypatch, console_logs):
    monkeypatch.setattr(fleet_mod, "_virsh_domstate", lambda name: "undefined")
    (console_logs.dir / "gpu-1.log.1").write_text("two boots ago\n")
    (console_logs.dir / "gpu-1.log").write_text("previous boot\n")

    fleet_mod._prepare_console_logs(_fleet())

    assert (console_logs.dir / "gpu-1.log.1").read_text() == "previous boot\n"
    assert not (console_logs.dir / "gpu-1.log.2").exists()


def test_prepare_console_logs_truncates_in_place_while_the_domain_runs(monkeypatch, console_logs):
    monkeypatch.setattr(fleet_mod, "_virsh_domstate", lambda name: "running")
    (console_logs.dir / "gpu-1.log").write_text("live output\n")

    fleet_mod._prepare_console_logs(_fleet())

    assert not (console_logs.dir / "gpu-1.log.1").exists()
    assert console_logs.priv_calls == [("console-prepare", str(console_logs.dir / "gpu-1.log"))]


def test_prepare_console_logs_does_not_rotate_an_empty_log(monkeypatch, console_logs):
    monkeypatch.setattr(fleet_mod, "_virsh_domstate", lambda name: "shut off")
    (console_logs.dir / "gpu-1.log").write_text("")

    fleet_mod._prepare_console_logs(_fleet())

    assert not (console_logs.dir / "gpu-1.log.1").exists()
    assert console_logs.priv_calls == [("console-prepare", str(console_logs.dir / "gpu-1.log"))]


def test_records_failure_surfaces_subprocess_stderr(monkeypatch):
    import subprocess

    captured: list[str] = []
    monkeypatch.setattr(fleet_mod.progress, "error", lambda msg: captured.append(msg))

    @fleet_mod._records_failure("fleet up failed")
    def boom():
        raise subprocess.CalledProcessError(
            1,
            ["virsh", "net-start", "brokkr-data"],
            stderr="error: Network is already in use by interface virbr4\n",
        )

    with pytest.raises(subprocess.CalledProcessError):
        boom()

    assert len(captured) == 1
    assert captured[0].startswith("fleet up failed:")
    assert "Network is already in use by interface virbr4" in captured[0]


def test_records_failure_without_stderr_falls_back_to_str(monkeypatch):
    captured: list[str] = []
    monkeypatch.setattr(fleet_mod.progress, "error", lambda msg: captured.append(msg))

    @fleet_mod._records_failure("fleet up failed")
    def boom():
        raise RuntimeError("plain failure")

    with pytest.raises(RuntimeError):
        boom()

    assert captured == ["fleet up failed: plain failure"]


def test_ensure_data_plane_bridge_calls_bridge_ensure_with_gateway(monkeypatch):
    calls: list[tuple] = []
    monkeypatch.setattr(network_mod, "sudo_priv", lambda *a, **k: calls.append(a))

    fleet_mod.ensure_data_plane_bridge(_fleet())

    assert calls == [
        ("bridge-ensure", "br-hydraos", "192.168.200.1", "24"),
        ("bridge-nat", "br-hydraos", "192.168.200.0/24"),
    ]


def test_grant_bpf_invokes_sim_priv(monkeypatch):
    calls: list[tuple] = []
    monkeypatch.setattr(fleet_mod, "_bpf_warned", False, raising=False)
    monkeypatch.setattr(fleet_mod, "sudo_priv", lambda *a, **k: calls.append(a))
    fleet_mod.grant_bpf()
    assert ("bpf-grant",) in calls


def test_revoke_bpf_invokes_sim_priv_best_effort(monkeypatch):
    calls: list[tuple] = []
    monkeypatch.setattr(fleet_mod, "sudo_priv", lambda *a, **k: calls.append((a, k)))
    fleet_mod.revoke_bpf()
    assert calls == [(("bpf-revoke",), {"check": False})]


def test_grant_bpf_leaves_warn_flag_unset_when_grant_fails(monkeypatch):
    monkeypatch.setattr(fleet_mod, "_bpf_warned", False, raising=False)

    def boom(*_a, **_k):
        raise RuntimeError("sim-priv not installed")

    monkeypatch.setattr(fleet_mod, "sudo_priv", boom)
    with pytest.raises(RuntimeError):
        fleet_mod.grant_bpf()
    assert fleet_mod._bpf_warned is False


def _stub_node_setup(monkeypatch, domstate: str) -> list[str]:
    verbs: list[str] = []
    for fn in (
        "ensure_overlay",
        "ensure_nvram",
        "add_lo0_alias",
        "_reclaim_stale_uuid",
        "start_ipmi_sim",
        "start_sushy_emulator",
    ):
        monkeypatch.setattr(fleet_mod, fn, lambda *a, **k: None)

    def virsh(verb, *a, **k):
        verbs.append(verb)
        return SimpleNamespace(stdout=domstate if verb == "domstate" else "")

    monkeypatch.setattr(fleet_mod, "virsh", virsh)
    return verbs


def _seed_fleet(seed: str) -> Fleet:
    return Fleet.model_validate({**_FLEET, "nodes": [{**_FLEET["nodes"][0], "seed": seed}, _FLEET["nodes"][1]]})


def test_setup_one_node_powers_on_a_seeded_node(monkeypatch):
    verbs = _stub_node_setup(monkeypatch, "shut off")
    fleet = _fleet()
    fleet_mod._setup_one_node(fleet, fleet.nodes[0], 0)
    assert verbs == ["define", "domstate", "start"]


def test_setup_one_node_leaves_a_seed_none_node_powered_off(monkeypatch):
    verbs = _stub_node_setup(monkeypatch, "shut off")
    fleet = _seed_fleet("none")
    fleet_mod._setup_one_node(fleet, fleet.nodes[0], 0)
    assert verbs == ["define", "domstate"]


def test_setup_one_node_keeps_a_running_seed_none_node_running(monkeypatch):
    verbs = _stub_node_setup(monkeypatch, "running")
    fleet = _seed_fleet("none")
    fleet_mod._setup_one_node(fleet, fleet.nodes[0], 0)
    assert verbs == ["define", "domstate"]


def _managed_xml(tag: str) -> str:
    return f"<hydraos:managed xmlns:hydraos='https://hydraos.local/sim/v1'>{tag}</hydraos:managed>"


def _stub_reclaim_virsh(monkeypatch, replies: dict[tuple[str, str], str]) -> list[tuple]:
    calls: list[tuple] = []

    def virsh(verb, *a, **k):
        calls.append((verb, *a))
        return SimpleNamespace(stdout=replies.get((verb, a[0] if a else ""), ""))

    monkeypatch.setattr(fleet_mod, "virsh", virsh)
    monkeypatch.setattr(process_utils, "virsh", virsh)
    monkeypatch.setattr(fleet_mod, "stop_sushy_emulator", lambda name: calls.append(("stop_sushy", name)))
    monkeypatch.setattr(fleet_mod, "purge_ipmi_sim", lambda name: calls.append(("purge_ipmi", name)))
    return calls


@pytest.fixture
def slot3(monkeypatch):
    monkeypatch.setenv("SIM_SLOT", "3")
    cfg.get_settings.cache_clear()


def _target_uuid() -> str:
    return fleet_mod.node_uuid(_fleet().nodes[0].ipmi_mac)


def test_reclaim_leaves_a_domain_another_slot_tags(monkeypatch, slot3):
    calls = _stub_reclaim_virsh(
        monkeypatch,
        {
            ("domname", _target_uuid()): "onb-1",
            ("domuuid", "onb-1"): _target_uuid(),
            ("metadata", "onb-1"): _managed_xml("hydraos-local-s1"),
        },
    )

    with pytest.raises(process_utils.SlotConflictError, match=r"onb-1.*hydraos-local-s1"):
        fleet_mod._reclaim_stale_uuid(_fleet().nodes[0])
    assert not [c for c in calls if c[0] in ("destroy", "undefine")]


def test_reclaim_undefines_a_stale_domain_this_slot_tags(monkeypatch, slot3):
    calls = _stub_reclaim_virsh(
        monkeypatch,
        {
            ("domname", _target_uuid()): "old-1",
            ("domuuid", "old-1"): _target_uuid(),
            ("metadata", "old-1"): _managed_xml("hydraos-local-s3"),
        },
    )

    fleet_mod._reclaim_stale_uuid(_fleet().nodes[0])

    assert ("undefine", "old-1", "--nvram") in calls
    assert ("stop_sushy", "old-1") in calls


def test_reclaim_refuses_an_untagged_domain_holding_the_name(monkeypatch, slot3):
    calls = _stub_reclaim_virsh(monkeypatch, {("domuuid", "gpu-1"): "11111111-2222-3333-4444-555555555555"})

    with pytest.raises(process_utils.SlotConflictError, match=r"gpu-1.*untagged"):
        fleet_mod._reclaim_stale_uuid(_fleet().nodes[0])
    assert not [c for c in calls if c[0] in ("destroy", "undefine")]


def test_setup_one_node_names_the_owning_slot_when_the_domain_name_is_taken(monkeypatch, slot3):
    for fn in ("ensure_overlay", "ensure_nvram", "add_lo0_alias", "start_ipmi_sim", "start_sushy_emulator"):
        monkeypatch.setattr(fleet_mod, fn, lambda *a, **k: None)
    calls = _stub_reclaim_virsh(
        monkeypatch,
        {
            ("domuuid", "gpu-1"): "11111111-2222-3333-4444-555555555555",
            ("metadata", "gpu-1"): _managed_xml("hydraos-local"),
        },
    )
    fleet = _fleet()

    with pytest.raises(process_utils.SlotConflictError, match="hydraos-local"):
        fleet_mod._setup_one_node(fleet, fleet.nodes[0], 0)
    assert "define" not in [c[0] for c in calls]


def _setup_over_same_name_same_uuid(monkeypatch, metadata: str | None) -> tuple[Fleet, list[tuple]]:
    for fn in ("ensure_overlay", "ensure_nvram", "add_lo0_alias", "start_ipmi_sim", "start_sushy_emulator"):
        monkeypatch.setattr(fleet_mod, fn, lambda *a, **k: None)
    replies = {("domname", _target_uuid()): "gpu-1", ("domuuid", "gpu-1"): _target_uuid()}
    if metadata is not None:
        replies[("metadata", "gpu-1")] = metadata
    return _fleet(), _stub_reclaim_virsh(monkeypatch, replies)


def test_setup_one_node_refuses_a_same_name_same_uuid_domain_another_slot_tags(monkeypatch, slot3):
    fleet, calls = _setup_over_same_name_same_uuid(monkeypatch, _managed_xml("hydraos-local"))

    with pytest.raises(process_utils.SlotConflictError, match=r"gpu-1.*hydraos-local"):
        fleet_mod._setup_one_node(fleet, fleet.nodes[0], 0)
    assert not [c for c in calls if c[0] in ("define", "destroy", "undefine")]


def test_setup_one_node_refuses_an_untagged_same_name_same_uuid_domain(monkeypatch, slot3):
    fleet, calls = _setup_over_same_name_same_uuid(monkeypatch, None)

    with pytest.raises(process_utils.SlotConflictError, match=r"gpu-1.*untagged"):
        fleet_mod._setup_one_node(fleet, fleet.nodes[0], 0)
    assert not [c for c in calls if c[0] in ("define", "destroy", "undefine")]


def test_setup_one_node_redefines_a_same_name_same_uuid_domain_this_slot_tags(monkeypatch, slot3):
    fleet, calls = _setup_over_same_name_same_uuid(monkeypatch, _managed_xml("hydraos-local-s3"))

    fleet_mod._setup_one_node(fleet, fleet.nodes[0], 0)

    assert [c[0] for c in calls if c[0] in ("define", "destroy", "undefine")] == ["define"]


def _ok(args: tuple) -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess(args, 0, "", "")


def _stub_macos_vm_lifecycle(monkeypatch):
    calls: list[tuple] = []
    monkeypatch.setattr(fleet_mod, "sudo_priv", lambda *a, **k: calls.append(a) or _ok(a))
    monkeypatch.setattr(network_mod, "sudo_priv", lambda *a, **k: calls.append(a) or _ok(a))
    monkeypatch.setattr(fleet_mod, "host_os", lambda: "macos")
    monkeypatch.setattr(fleet_mod.applied, "read", lambda: None)
    monkeypatch.setattr(fleet_mod.progress, "set", lambda *a, **k: None)
    for fn in (
        "render_xmls",
        "write_bootptab",
        "add_lo_alias",
        "_recover_orphaned_nics",
        "_prepare_console_logs",
        "per_node_setup",
        "wait_for_spoke",
        "_log_guest_path_addrs",
        "_make_console_logs_readable",
        "remove_bootptab",
        "stop_socket_vmnet",
        "stop_sushy_emulator",
        "purge_ipmi_sim",
        "remove_lo0_alias",
    ):
        monkeypatch.setattr(fleet_mod, fn, lambda *a, **k: None, raising=False)
    monkeypatch.setattr(fleet_mod, "start_socket_vmnet", lambda *a, **k: [])
    monkeypatch.setattr(fleet_mod, "cmd_succeeds", lambda *a, **k: False)
    monkeypatch.setattr(fleet_mod, "_bpf_warned", False, raising=False)
    return calls


def _dhcp_fleet(dhcp: bool) -> Fleet:
    return Fleet.model_validate({**_FLEET, "network": {**_FLEET["network"], "dhcp": dhcp}})


def test_vm_up_grants_bpf_when_dhcp_enabled(monkeypatch):
    calls = _stub_macos_vm_lifecycle(monkeypatch)
    fleet_mod.VmOps().up(_dhcp_fleet(True))
    assert ("bpf-grant",) in calls


def test_vm_up_skips_bpf_grant_when_dhcp_disabled(monkeypatch):
    calls = _stub_macos_vm_lifecycle(monkeypatch)
    fleet_mod.VmOps().up(_dhcp_fleet(False))
    assert ("bpf-grant",) not in calls


def test_vm_down_revokes_bpf_unconditionally_on_macos(monkeypatch):
    calls = _stub_macos_vm_lifecycle(monkeypatch)
    fleet_mod._vm_down(None)
    assert ("bpf-revoke",) in calls


def test_orphaned_nic_recovery_power_cycles_only_the_domains_this_slot_owns(monkeypatch):
    destroyed: list[str] = []

    def virsh(*a, **_k):
        if a[0] == "destroy":
            destroyed.append(a[1])
        return SimpleNamespace(stdout="running" if a[0] == "domstate" else "<domain/>")

    monkeypatch.setattr(network_mod, "virsh", virsh)
    owners = {"gpu-1": "hydraos-local-s1", "gpu-2": "hydraos-local", "gpu-3": ""}
    monkeypatch.setattr(process_utils, "_domain_tag", lambda name: owners[name])

    assert network_mod._recover_orphaned_nics(["gpu-1", "gpu-2", "gpu-3"]) == ["gpu-2"]
    assert destroyed == ["gpu-2"]


def test_add_bmc_reject_route_invokes_sim_priv_with_the_network(monkeypatch):
    calls: list[tuple] = []
    monkeypatch.setattr(network_mod, "sudo_priv", lambda *a, **k: calls.append((a, k)))
    network_mod.add_bmc_reject_route("192.168.105.7/24")
    assert calls == [(("bmc-route-add", "192.168.105.0/24"), {})]


def test_remove_bmc_reject_route_is_best_effort(monkeypatch):
    calls: list[tuple] = []
    monkeypatch.setattr(network_mod, "sudo_priv", lambda *a, **k: calls.append((a, k)) or _ok(a))
    network_mod.remove_bmc_reject_route("192.168.105.0/24")
    assert calls == [(("bmc-route-del", "192.168.105.0/24"), {"check": False, "capture": True})]


def test_vm_up_installs_the_bmc_reject_route(monkeypatch):
    calls = _stub_macos_vm_lifecycle(monkeypatch)
    fleet_mod.VmOps().up(_fleet())
    assert ("bmc-route-add", "192.168.105.0/24") in calls


def test_vm_down_removes_the_bmc_reject_route(monkeypatch):
    calls = _stub_macos_vm_lifecycle(monkeypatch)
    fleet_mod._vm_down(_fleet())
    assert ("bmc-route-del", "192.168.105.0/24") in calls


def test_vm_down_without_a_fleet_leaves_the_bmc_reject_route(monkeypatch):
    calls = _stub_macos_vm_lifecycle(monkeypatch)
    fleet_mod._vm_down(None)
    assert not [c for c in calls if c[0].startswith("bmc-route-")]


def test_vm_nuke_removes_the_bmc_reject_route(monkeypatch, tmp_path):
    calls = _stub_macos_vm_lifecycle(monkeypatch)
    monkeypatch.setattr(fleet_mod, "hydraos_tagged_domains", lambda: [])
    monkeypatch.setattr(fleet_mod, "ipmi_sim_registered_names", lambda: [])
    monkeypatch.setattr(fleet_mod, "bmc_lo_aliases", lambda _cidr: [])
    state = SimpleNamespace(run_dir=tmp_path, overlay_root=tmp_path, nvram_root=tmp_path, sushy_conf_dir=tmp_path)
    monkeypatch.setattr(fleet_mod, "get_settings", lambda: SimpleNamespace(state=state))
    fleet_mod._vm_nuke_extras(_fleet())
    assert ("bmc-route-del", "192.168.105.0/24") in calls


class _RecordingLog:
    def __init__(self) -> None:
        self.warnings: list[str] = []

    def warn(self, msg: str) -> None:
        self.warnings.append(msg)

    def info(self, msg: str) -> None:
        pass

    def error(self, msg: str) -> None:
        pass

    def skip(self, msg: str) -> None:
        pass

    def detail(self, msg: str) -> None:
        pass

    def success(self, msg: str) -> None:
        pass


@pytest.fixture
def rec_log(monkeypatch):
    rec = _RecordingLog()
    monkeypatch.setattr(fleet_mod, "log", rec)
    return rec


def _passthrough_fleet() -> Fleet:
    nodes = [{**_FLEET["nodes"][0], "passthrough": ["0000:01:00.0"]}]
    return Fleet.model_validate({**_FLEET, "nodes": nodes})


def test_no_degradation_report_under_hardware_acceleration(monkeypatch, rec_log):
    monkeypatch.setattr(fleet_mod, "detect_accel", lambda: "kvm")
    fleet_mod.report_accel_degradation()
    assert rec_log.warnings == []


def test_degradation_report_copies_the_canonical_block_verbatim(monkeypatch, rec_log):
    monkeypatch.setattr(fleet_mod, "detect_accel", lambda: "tcg")
    fleet_mod.report_accel_degradation()
    blob = "\n".join(rec_log.warnings)
    assert fleet_mod.TCG_DEGRADATION_PREAMBLE in blob
    assert fleet_mod.TCG_DEGRADATION_CAUSES in blob
    assert fleet_mod.TCG_DEGRADATION_FORCED not in blob


def test_forced_degradation_replaces_the_cause_block(monkeypatch, rec_log):
    monkeypatch.setattr(fleet_mod, "detect_accel", lambda: "tcg")
    monkeypatch.setenv("LOCAL_ACCEL", "tcg")
    cfg.get_settings.cache_clear()

    fleet_mod.report_accel_degradation()

    blob = "\n".join(rec_log.warnings)
    assert fleet_mod.TCG_DEGRADATION_PREAMBLE in blob
    assert fleet_mod.TCG_DEGRADATION_FORCED in blob
    assert fleet_mod.TCG_DEGRADATION_CAUSES not in blob


def test_brief_degradation_report_is_one_sentence(monkeypatch, rec_log):
    monkeypatch.setattr(fleet_mod, "detect_accel", lambda: "tcg")
    fleet_mod.report_accel_degradation(brief=True)
    assert rec_log.warnings == [fleet_mod.TCG_DEGRADATION_BRIEF]


def test_passthrough_under_tcg_warns_and_does_not_raise(monkeypatch, rec_log):
    monkeypatch.setattr(fleet_mod, "detect_accel", lambda: "tcg")
    fleet_mod.report_accel_degradation(_passthrough_fleet())
    assert any("passthrough" in w for w in rec_log.warnings)


def test_no_passthrough_warning_without_a_passthrough_node(monkeypatch, rec_log):
    monkeypatch.setattr(fleet_mod, "detect_accel", lambda: "tcg")
    fleet_mod.report_accel_degradation(_fleet())
    assert not any("passthrough" in w for w in rec_log.warnings)


def _green_host(monkeypatch, tmp_path):
    stub = tmp_path / "stub"
    stub.write_text("")
    bindir = tmp_path / "bin"
    bindir.mkdir()
    (bindir / "sushy-emulator").write_text("")
    monkeypatch.setenv("LOCAL_FLEET_PATH", str(stub))
    monkeypatch.setenv("LOCAL_SOCKET_VMNET_BIN", str(stub))
    monkeypatch.setenv("LOCAL_IPMI_SIM_BIN", str(stub))
    monkeypatch.setenv("LOCAL_PYTHON_BIN", str(bindir))
    cfg.get_settings.cache_clear()
    monkeypatch.setattr("shutil.which", lambda _t: "/usr/bin/stub")
    monkeypatch.setattr(fleet_mod, "host_os", lambda: "macos")
    monkeypatch.setattr(fleet_mod, "_libvirt_probe", lambda: (True, ""))


def test_preflight_reports_degradation_without_blocking(monkeypatch, tmp_path, rec_log):
    _green_host(monkeypatch, tmp_path)
    monkeypatch.setattr(fleet_mod, "detect_accel", lambda: "tcg")

    fleet_mod.preflight()

    assert any(fleet_mod.TCG_DEGRADATION_PREAMBLE in w for w in rec_log.warnings)
