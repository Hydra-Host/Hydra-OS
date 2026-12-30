from __future__ import annotations

import fnmatch
import json
import subprocess
from types import SimpleNamespace

import local.fleet as fleet_mod
import local.network as network_mod
import local.process_utils as process_utils
import pytest
import yaml
from local import applied, host_ledger, verify
from local import device_atoms as da
from local.derived import sim_device_uuid
from local.host_ledger import LedgerEntry
from local.network import NatRule
from local.schema import Fleet
from local.zones import zone_uuid

_NODES = [
    {"name": "gpu-1", "ipmi_mac": "52:54:00:bc:00:01", "data_mac": "52:54:00:da:00:01"},
    {"name": "gpu-2", "ipmi_mac": "52:54:00:bc:00:02", "data_mac": "52:54:00:da:00:02"},
]
_NET_A = {"name": "hydraos-net", "cidr": "192.168.200.0/24", "domain": "sim.local", "bmc_cidr": "192.168.105.0/24"}
_NET_B = {**_NET_A, "cidr": "10.10.0.0/24", "bmc_cidr": "10.20.0.0/24"}


def _fleet(network: dict) -> Fleet:
    return Fleet.model_validate({"network": network, "nodes": _NODES})


@pytest.fixture
def host(monkeypatch, tmp_path):
    calls: list[tuple] = []

    def record(*a, **_k):
        calls.append(a)
        return subprocess.CompletedProcess(a, 0, "", "")

    monkeypatch.setattr(fleet_mod, "sudo_priv", record)
    monkeypatch.setattr(network_mod, "sudo_priv", record)
    monkeypatch.setattr(fleet_mod, "host_os", lambda: "linux")
    monkeypatch.setattr(fleet_mod, "remove_lo_alias", lambda ip: calls.append(("lo-del", ip)))
    monkeypatch.setattr(fleet_mod, "remove_lo0_alias", lambda ip: calls.append(("lo-del", ip)))
    monkeypatch.setattr(fleet_mod, "stop_sushy_emulator", lambda name: None)
    monkeypatch.setattr(fleet_mod, "purge_ipmi_sim", lambda name: None)
    monkeypatch.setattr(fleet_mod, "cmd_succeeds", lambda *a, **k: False)
    monkeypatch.setattr(fleet_mod, "hydraos_tagged_domains", lambda: [])
    monkeypatch.setattr(fleet_mod, "ipmi_sim_registered_names", lambda: [])
    live = {"192.168.105.0/24": ["192.168.105.10", "192.168.105.11"], "10.20.0.0/24": ["10.20.0.10"]}
    monkeypatch.setattr(fleet_mod, "bmc_lo_aliases", lambda cidr: live.get(cidr, []))
    state = SimpleNamespace(run_dir=tmp_path, overlay_root=tmp_path, nvram_root=tmp_path, sushy_conf_dir=tmp_path)
    paths = SimpleNamespace(data_bridge="br-hydraos", libvirt_uri="qemu:///system", virsh_bin="virsh")
    monkeypatch.setattr(fleet_mod, "get_settings", lambda: SimpleNamespace(state=state, paths=paths))
    return calls


def _applied(monkeypatch, manifest):
    monkeypatch.setattr(fleet_mod.applied, "read", lambda: manifest)


def test_nuke_sweeps_aliases_routes_and_nat_of_both_generations(monkeypatch, host):
    _applied(monkeypatch, applied.manifest(_fleet(_NET_A)))

    fleet_mod._vm_nuke_extras(_fleet(_NET_B))

    assert {c[1] for c in host if c[0] == "lo-del"} == {"192.168.105.10", "192.168.105.11", "10.20.0.10"}
    assert {c[1] for c in host if c[0] == "bmc-route-del"} == {"192.168.105.0/24", "10.20.0.0/24"}
    (bridge_del,) = [c for c in host if c[0] == "bridge-del"]
    assert bridge_del[1] == "br-hydraos"
    assert set(bridge_del[2:]) == {"192.168.200.0/24", "10.10.0.0/24"}


def test_nuke_deletes_the_pre_rebrand_bridge_too(monkeypatch, host):
    (network_mod.SYS_NET / "br-brokkr" / "bridge").mkdir(parents=True)
    host_ledger.record(LedgerEntry("bridge-nat", "10.10.0.0/24", "br-brokkr"))
    _applied(monkeypatch, applied.manifest(_fleet(_NET_A)))

    fleet_mod._vm_nuke_extras(_fleet(_NET_A))

    deletes = {c[1]: set(c[2:]) for c in host if c[0] == "bridge-del"}
    assert deletes == {"br-hydraos": {"192.168.200.0/24"}, "br-brokkr": {"192.168.200.0/24", "10.10.0.0/24"}}
    assert host_ledger.read() == []


def test_nuke_skips_a_pre_rebrand_bridge_the_host_does_not_have(monkeypatch, host):
    _applied(monkeypatch, applied.manifest(_fleet(_NET_A)))

    fleet_mod._vm_nuke_extras(_fleet(_NET_A))

    assert [c[1] for c in host if c[0] == "bridge-del"] == ["br-hydraos"]


def test_nuke_without_a_fleet_still_sweeps_the_applied_generation(monkeypatch, host):
    _applied(monkeypatch, applied.manifest(_fleet(_NET_A)))

    fleet_mod._vm_nuke_extras(None)

    assert [c for c in host if c[0] == "bmc-route-del"] == [("bmc-route-del", "192.168.105.0/24")]
    assert [c for c in host if c[0] == "bridge-del"] == [("bridge-del", "br-hydraos", "192.168.200.0/24")]


def test_nuke_of_an_unchanged_network_touches_each_cidr_once(monkeypatch, host):
    _applied(monkeypatch, applied.manifest(_fleet(_NET_A)))

    fleet_mod._vm_nuke_extras(_fleet(_NET_A))

    assert [c for c in host if c[0] == "bmc-route-del"] == [("bmc-route-del", "192.168.105.0/24")]
    assert [c for c in host if c[0] == "bridge-del"] == [("bridge-del", "br-hydraos", "192.168.200.0/24")]


def test_down_removes_the_applied_aliases_and_route_with_the_current_ones(monkeypatch, host):
    _applied(monkeypatch, applied.manifest(_fleet(_NET_A)))

    fleet_mod._vm_down(_fleet(_NET_B))

    assert {c[1] for c in host if c[0] == "lo-del"} == {"192.168.105.10", "192.168.105.11", "10.20.0.10", "10.20.0.11"}
    assert {c[1] for c in host if c[0] == "bmc-route-del"} == {"192.168.105.0/24", "10.20.0.0/24"}


def test_down_without_a_fleet_removes_the_applied_generation(monkeypatch, host):
    _applied(monkeypatch, applied.manifest(_fleet(_NET_A)))

    fleet_mod._vm_down(None)

    assert {c[1] for c in host if c[0] == "lo-del"} == {"192.168.105.10", "192.168.105.11"}
    assert [c for c in host if c[0] == "bmc-route-del"] == [("bmc-route-del", "192.168.105.0/24")]


def test_down_powers_off_only_the_running_domains_this_slot_owns(monkeypatch, host):
    _applied(monkeypatch, None)
    destroyed: list[str] = []

    def virsh(*a, **_k):
        if a[0] == "destroy":
            destroyed.append(a[1])
        return SimpleNamespace(stdout="running")

    monkeypatch.setattr(fleet_mod, "cmd_succeeds", lambda *a, **k: True)
    monkeypatch.setattr(fleet_mod, "virsh", virsh)
    owners = {"gpu-1": "hydraos-local-s1", "gpu-2": "hydraos-local"}
    monkeypatch.setattr(process_utils, "_domain_tag", lambda name: owners[name])

    fleet_mod._vm_down(_fleet(_NET_A))

    assert destroyed == ["gpu-2"]


def _ledger(*entries: LedgerEntry) -> None:
    for e in entries:
        host_ledger.record(e)


def test_nuke_sweeps_host_state_a_failed_bring_up_added_after_the_desired_generation_moved(monkeypatch, host):
    _applied(monkeypatch, None)
    _ledger(
        LedgerEntry("lo-alias", "192.168.105.10"),
        LedgerEntry("lo-alias", "192.168.105.11"),
        LedgerEntry("bmc-route", "192.168.105.0/24"),
    )

    fleet_mod._vm_nuke_extras(_fleet(_NET_B))

    assert {"192.168.105.10", "192.168.105.11"} <= {c[1] for c in host if c[0] == "lo-del"}
    assert ("bmc-route-del", "192.168.105.0/24") in host


def test_nuke_sweeps_every_ledgered_generation_not_only_the_applied_one(monkeypatch, host):
    _applied(monkeypatch, applied.manifest(_fleet({**_NET_A, "bmc_cidr": "192.168.147.0/24"})))
    _ledger(*(LedgerEntry("bmc-route", f"192.168.{n}.0/24") for n in (145, 146, 147)))

    fleet_mod._vm_nuke_extras(None)

    assert sorted(c[1] for c in host if c[0] == "bmc-route-del") == [
        "192.168.145.0/24",
        "192.168.146.0/24",
        "192.168.147.0/24",
    ]


def test_cidr_change_rebuild_removes_the_retired_cidrs_nat_and_forward_rules_recorded_only_in_the_ledger(
    monkeypatch, host
):
    _applied(monkeypatch, applied.manifest(_fleet(_NET_A)))
    _ledger(LedgerEntry("bridge-nat", "172.30.0.0/24", "br-hydraos"))

    fleet_mod._vm_nuke_extras(_fleet(_NET_B))

    verbs = [c[0] for c in host]
    assert ("nat-del", "br-hydraos", "172.30.0.0/24") in host
    assert verbs.index("nat-del") < verbs.index("bridge-del")
    assert host_ledger.read() == []


def test_down_removes_only_the_retired_nat_pairs_and_keeps_the_current_one(monkeypatch, host):
    _applied(monkeypatch, applied.manifest(_fleet(_NET_A)))
    _ledger(
        LedgerEntry("bridge-nat", "172.30.0.0/24", "br-hydraos"),
        LedgerEntry("bridge-nat", "10.10.0.0/24", "br-hydraos"),
    )

    fleet_mod._vm_down(_fleet(_NET_B))

    assert [c for c in host if c[0] == "nat-del"] == [("nat-del", "br-hydraos", "172.30.0.0/24")]
    assert host_ledger.read() == [LedgerEntry("bridge-nat", "10.10.0.0/24", "br-hydraos")]


def test_a_failed_privileged_delete_is_logged_and_kept_in_the_ledger(monkeypatch, host):
    warnings: list[str] = []
    _applied(monkeypatch, None)
    _ledger(LedgerEntry("bmc-route", "192.168.145.0/24"))

    def refuse_route_del(verb, *args, **_k):
        host.append((verb, *args))
        if verb == "bmc-route-del":
            return subprocess.CompletedProcess((verb, *args), 1, "", "RTNETLINK answers: Operation not permitted\n")
        return subprocess.CompletedProcess((verb, *args), 0, "", "")

    monkeypatch.setattr(network_mod, "sudo_priv", refuse_route_del)
    monkeypatch.setattr(network_mod, "reject_routes", lambda: ["192.168.145.0/24"])
    monkeypatch.setattr(network_mod.log, "warn", warnings.append)

    fleet_mod._vm_down(None)

    assert any("bmc-route-del 192.168.145.0/24" in w and "Operation not permitted" in w for w in warnings)
    assert LedgerEntry("bmc-route", "192.168.145.0/24") in host_ledger.read()


def test_a_failed_bridge_del_is_logged_and_keeps_the_pairs_it_was_passed(monkeypatch, host):
    warnings: list[str] = []
    _applied(monkeypatch, applied.manifest(_fleet(_NET_A)))
    _ledger(LedgerEntry("bridge-nat", "192.168.200.0/24", "br-hydraos"))

    def refuse(verb, *args, **_k):
        host.append((verb, *args))
        return subprocess.CompletedProcess((verb, *args), 1, "", "Cannot find device\n")

    monkeypatch.setattr(fleet_mod, "sudo_priv", refuse)
    monkeypatch.setattr(network_mod, "sudo_priv", refuse)
    monkeypatch.setattr(network_mod, "reject_routes", lambda: [])
    monkeypatch.setattr(fleet_mod.log, "warn", warnings.append)
    monkeypatch.setattr(network_mod.log, "warn", warnings.append)

    fleet_mod._vm_nuke_extras(None)

    assert any(w.startswith("bridge-del br-hydraos") and "Cannot find device" in w for w in warnings)
    assert host_ledger.read() == [LedgerEntry("bridge-nat", "192.168.200.0/24", "br-hydraos")]


class _FakeRedis:
    def __init__(self, data: dict[str, str]):
        self.data = dict(data)

    def scan_iter(self, match: str, count: int = 10):
        yield from (k for k in sorted(self.data) if fnmatch.fnmatchcase(k, match))

    def get(self, key: str):
        return self.data.get(key)

    def delete(self, *keys: str) -> int:
        return sum(1 for key in keys if self.data.pop(key, None) is not None)

    def eval(self, script: str, numkeys: int, key: str, expected: str) -> int:
        if self.data.get(key) == expected:
            del self.data[key]
            return 1
        return 0

    def close(self) -> None:
        pass


def _netplan_atom(*addresses: str) -> str:
    ethernets = {
        "eth0": {
            "match": {"macaddress": "52:54:00:da:00:01"},
            "dhcp4": False,
            "addresses": list(addresses),
            "nameservers": {"addresses": ["1.1.1.1"]},
        }
    }
    netplan = yaml.safe_dump({"network": {"version": 2, "ethernets": ethernets}})
    return json.dumps({"status": "ok", "value": {"yaml": netplan}, "written_at": 1, "request_id": None})


def _rebuild(monkeypatch, desired: Fleet, previous: Fleet | None, netplan: str) -> _FakeRedis:
    store = {"manifest": applied.manifest(previous) if previous else None}
    monkeypatch.setattr(fleet_mod.applied, "read", lambda: store["manifest"])
    monkeypatch.setattr(fleet_mod, "cmd_nuke", lambda args: store.update(manifest=None))
    monkeypatch.setattr(fleet_mod, "_seed_hub", lambda: None)
    monkeypatch.setattr(fleet_mod, "cmd_init", lambda args: 0)
    monkeypatch.setattr(fleet_mod, "cmd_up", lambda args: 0)
    data = {}
    for i in range(2):
        prefix = f"{zone_uuid(0)}:device:{sim_device_uuid(i)}:"
        data.update({f"{prefix}{suffix}": "{}" for suffix in da.MANAGED_SUFFIXES})
        data.update({f"{prefix}{suffix}": netplan for suffix in da.NETPLAN_SUFFIXES})
    r = _FakeRedis(data)
    monkeypatch.setattr(fleet_mod.redis.Redis, "from_url", lambda *a, **k: r)
    assert fleet_mod._full_rebuild(SimpleNamespace(), desired) == 0
    return r


def test_cidr_change_rebuild_withdraws_the_kept_devices_netplan_atoms(monkeypatch):
    r = _rebuild(monkeypatch, _fleet(_NET_B), _fleet(_NET_A), _netplan_atom("192.168.200.10/24"))

    for i in range(2):
        prefix = f"{zone_uuid(0)}:device:{sim_device_uuid(i)}:"
        assert f"{prefix}config:netplan:live" not in r.data
        assert f"{prefix}config:netplan:deploy" not in r.data
        assert f"{prefix}device_record" in r.data
        assert f"{prefix}pointers" in r.data


def test_rebuild_with_an_unchanged_cidr_keeps_the_netplan_atoms(monkeypatch):
    desired = _fleet({**_NET_A, "bmc_cidr": "10.20.0.0/24"})
    r = _rebuild(monkeypatch, desired, _fleet(_NET_A), _netplan_atom("192.168.200.10/24"))

    assert f"{zone_uuid(0)}:device:{sim_device_uuid(0)}:config:netplan:live" in r.data
    assert f"{zone_uuid(0)}:device:{sim_device_uuid(0)}:config:netplan:deploy" in r.data


def test_rebuild_without_an_applied_manifest_withdraws_netplan_atoms_from_the_old_cidr(monkeypatch):
    r = _rebuild(monkeypatch, _fleet(_NET_B), None, _netplan_atom("192.168.200.10/24"))

    for i in range(2):
        prefix = f"{zone_uuid(0)}:device:{sim_device_uuid(i)}:"
        assert f"{prefix}config:netplan:live" not in r.data
        assert f"{prefix}config:netplan:deploy" not in r.data
        assert f"{prefix}device_record" in r.data


def test_rebuild_without_an_applied_manifest_keeps_netplan_atoms_inside_the_desired_cidr(monkeypatch):
    r = _rebuild(monkeypatch, _fleet(_NET_A), None, _netplan_atom("192.168.200.10/24"))

    assert f"{zone_uuid(0)}:device:{sim_device_uuid(0)}:config:netplan:live" in r.data
    assert f"{zone_uuid(0)}:device:{sim_device_uuid(1)}:config:netplan:deploy" in r.data


def test_rebuild_withdraws_an_unparseable_netplan_atom(monkeypatch):
    r = _rebuild(monkeypatch, _fleet(_NET_A), _fleet(_NET_A), "network: {version: 2")

    assert f"{zone_uuid(0)}:device:{sim_device_uuid(0)}:config:netplan:live" not in r.data
    assert f"{zone_uuid(0)}:device:{sim_device_uuid(0)}:device_record" in r.data


def _sweep_host(monkeypatch, tmp_path, bindings, *, lo=(), routes=(), rules=()) -> tuple[list[tuple], list[str]]:
    calls: list[tuple] = []
    lines: list[str] = []
    monkeypatch.setattr(verify, "_registered_slots", lambda: [b.slot for b in bindings])
    by_slot = {b.slot: b for b in bindings}
    monkeypatch.setattr(verify, "_slot_bindings", lambda slot: by_slot[slot])
    monkeypatch.setattr(verify, "slot_state_root", lambda slot: tmp_path / f"slot-{slot}")
    monkeypatch.setattr(fleet_mod, "host_os", lambda: "linux")
    monkeypatch.setattr(fleet_mod, "lo_aliases", lambda: list(lo))
    monkeypatch.setattr(fleet_mod, "reject_routes", lambda: list(routes))
    monkeypatch.setattr(fleet_mod, "nat_rules", lambda: list(rules))
    monkeypatch.setattr(fleet_mod, "ensure_sudo_cached", lambda: calls.append(("sudo-cache",)))
    monkeypatch.setattr(
        fleet_mod, "sudo_priv", lambda *a, **k: calls.append(a) or subprocess.CompletedProcess(a, 0, "", "")
    )
    rec = SimpleNamespace(**{m: lines.append for m in ("info", "warn", "error", "success", "skip", "detail")})
    monkeypatch.setattr(fleet_mod, "log", rec)
    monkeypatch.setattr(network_mod, "log", rec)
    return calls, lines


def _slot(slot: int, bmc: str, data: str, present: bool = True, ledger=()) -> verify.SlotBindings:
    bridge = "br-hydraos" if slot == 0 else f"br-hydraos-s{slot}"
    return verify.SlotBindings(slot, bmc, data, bridge, present, tuple(ledger))


def test_sweep_host_lists_without_removing_unless_yes(monkeypatch, tmp_path):
    calls, lines = _sweep_host(
        monkeypatch,
        tmp_path,
        [_slot(2, "192.168.107.0/24", "192.168.202.0/24")],
        lo=["127.0.0.1", "192.168.107.10", "192.168.145.10"],
        rules=[
            NatRule("forward-accept", "br-hydraos-s2", "192.168.202.0/24"),
            NatRule("forward-accept", "br-hydraos-s2", "192.168.232.0/24"),
        ],
    )

    assert fleet_mod.cmd_sweep_host(SimpleNamespace(yes=False)) == 0
    assert calls == []
    assert any("192.168.145.10" in line for line in lines)
    assert any("br-hydraos-s2 192.168.232.0/24" in line for line in lines)
    assert not any("192.168.107.10" in line or "192.168.202.0/24" in line for line in lines)

    assert fleet_mod.cmd_sweep_host(SimpleNamespace(yes=True)) == 0
    assert ("lo-del", "192.168.145.10") in calls
    assert ("nat-del", "br-hydraos-s2", "192.168.232.0/24") in calls
    assert not [c for c in calls if c[0] == "bridge-del"]


def test_sweep_host_skips_entries_another_slots_ledger_records(monkeypatch, tmp_path):
    calls, _ = _sweep_host(
        monkeypatch,
        tmp_path,
        [
            _slot(0, "192.168.105.0/24", "192.168.200.0/24"),
            _slot(3, "192.168.108.0/24", "192.168.203.0/24", ledger=[LedgerEntry("lo-alias", "192.168.146.10")]),
        ],
        lo=["192.168.145.10", "192.168.146.10"],
    )

    assert fleet_mod.cmd_sweep_host(SimpleNamespace(yes=True)) == 0
    assert [c for c in calls if c[0] == "lo-del"] == [("lo-del", "192.168.145.10")]


def test_sweep_host_dry_run_lists_only_what_no_slots_ledger_records(monkeypatch, tmp_path):
    calls, lines = _sweep_host(
        monkeypatch,
        tmp_path,
        [
            _slot(0, "192.168.105.0/24", "192.168.200.0/24", ledger=[LedgerEntry("lo-alias", "192.168.145.10")]),
            _slot(
                3,
                "192.168.108.0/24",
                "192.168.203.0/24",
                ledger=[
                    LedgerEntry("lo-alias", "192.168.146.10"),
                    LedgerEntry("bmc-route", "192.168.147.0/24"),
                    LedgerEntry("bridge-nat", "192.168.233.0/24", "br-hydraos-s3"),
                ],
            ),
        ],
        lo=["192.168.145.10", "192.168.146.10", "10.20.0.10"],
        routes=["192.168.147.0/24", "10.20.0.0/24"],
        rules=[
            NatRule("forward-accept", "br-hydraos-s3", "192.168.233.0/24"),
            NatRule("forward-accept", "br-hydraos-s3", "192.168.234.0/24"),
        ],
    )

    assert fleet_mod.cmd_sweep_host(SimpleNamespace(yes=False)) == 0
    assert calls == []
    assert [line for line in lines if line.startswith("unowned:")] == [
        "unowned: lo-del 10.20.0.10",
        "unowned: bmc-route-del 10.20.0.0/24",
        "unowned: nat-del br-hydraos-s3 192.168.234.0/24",
    ]


def test_sweep_host_removes_a_related_rule_with_its_unbound_bridge(monkeypatch, tmp_path):
    calls, _ = _sweep_host(
        monkeypatch,
        tmp_path,
        [_slot(0, "192.168.105.0/24", "192.168.200.0/24")],
        routes=["192.168.145.0/24"],
        rules=[
            NatRule("forward-related", "br-hydraos-s9", None),
            NatRule("forward-related", "br-hydraos", None),
            NatRule("forward-accept", "br-hydraos-s9", "172.30.0.0/24"),
            NatRule("masquerade", None, "172.30.0.0/24"),
        ],
    )

    assert fleet_mod.cmd_sweep_host(SimpleNamespace(yes=True)) == 0
    assert ("bmc-route-del", "192.168.145.0/24") in calls
    assert ("bridge-del", "br-hydraos-s9") in calls
    assert not [c for c in calls if c[0] == "bridge-del" and c[1] == "br-hydraos"]
    assert [c for c in calls if c[0] == "nat-del"] == [("nat-del", "br-hydraos-s9", "172.30.0.0/24")]


def test_sweep_host_leaves_a_masquerade_no_sim_rule_pairs(monkeypatch, tmp_path):
    calls, lines = _sweep_host(
        monkeypatch,
        tmp_path,
        [_slot(0, "192.168.105.0/24", "192.168.200.0/24")],
        rules=[NatRule("masquerade", None, "192.168.122.0/24")],
    )

    assert fleet_mod.cmd_sweep_host(SimpleNamespace(yes=False)) == 0
    assert not any(line.startswith("unowned:") for line in lines)

    assert fleet_mod.cmd_sweep_host(SimpleNamespace(yes=True)) == 0
    assert not [c for c in calls if c[0] == "nat-del"]


def test_sweep_host_refuses_when_a_registered_sibling_has_no_manifest(monkeypatch, tmp_path):
    calls, lines = _sweep_host(
        monkeypatch,
        tmp_path,
        [_slot(0, "192.168.105.0/24", "192.168.200.0/24", present=False), _slot(2, "10.0.0.0/24", "10.1.0.0/24")],
        lo=["192.168.105.10"],
    )

    assert fleet_mod.cmd_sweep_host(SimpleNamespace(yes=True)) == 1
    assert calls == []
    assert any("slot 0" in line for line in lines)


def test_sweep_host_refuses_when_the_registry_cannot_be_read(monkeypatch, tmp_path):
    calls, _ = _sweep_host(monkeypatch, tmp_path, [])
    monkeypatch.setattr(verify, "_registered_slots", lambda: None)

    assert fleet_mod.cmd_sweep_host(SimpleNamespace(yes=True)) == 1
    assert calls == []


def test_sweep_host_never_names_a_siblings_live_pairs(monkeypatch, tmp_path):
    calls, lines = _sweep_host(
        monkeypatch,
        tmp_path,
        [_slot(0, "192.168.160.0/24", "192.168.230.0/24"), _slot(2, "192.168.107.0/24", "192.168.202.0/24")],
        lo=["192.168.160.10", "192.168.107.10"],
        rules=[
            NatRule("forward-accept", "br-hydraos", "192.168.230.0/24"),
            NatRule("masquerade", None, "192.168.230.0/24"),
            NatRule("forward-related", "br-hydraos", None),
        ],
    )

    assert fleet_mod.cmd_sweep_host(SimpleNamespace(yes=True)) == 0
    assert not any("192.168.160" in line or "192.168.230" in line for line in lines)
    assert calls == [("sudo-cache",)]


def test_sweep_host_reports_a_failed_delete(monkeypatch, tmp_path):
    _, lines = _sweep_host(
        monkeypatch, tmp_path, [_slot(0, "192.168.105.0/24", "192.168.200.0/24")], lo=["192.168.145.10"]
    )
    monkeypatch.setattr(
        fleet_mod,
        "sudo_priv",
        lambda *a, **k: subprocess.CompletedProcess(a, 2, "", "RTNETLINK answers: Cannot assign requested address"),
    )

    assert fleet_mod.cmd_sweep_host(SimpleNamespace(yes=True)) == 1
    assert any("lo-del 192.168.145.10" in line and "Cannot assign" in line for line in lines)


def _nuke_host(monkeypatch, os_name: str, probes: list[tuple[bool, str]]) -> list[tuple]:
    calls: list[tuple] = []
    answers = iter(probes)
    monkeypatch.setattr(fleet_mod, "host_os", lambda: os_name)
    monkeypatch.setattr(fleet_mod, "_libvirt_probe", lambda: next(answers))
    monkeypatch.setattr(
        fleet_mod, "run", lambda *a, **_k: calls.append(("run", *a)) or subprocess.CompletedProcess(a, 0, "", "")
    )
    monkeypatch.setattr(fleet_mod, "cmd_down", lambda args: calls.append(("down",)))
    monkeypatch.setattr(fleet_mod, "load_fleet", lambda: None)
    monkeypatch.setattr(fleet_mod, "_ops_for", lambda f: SimpleNamespace(nuke=lambda f: calls.append(("sweep",))))
    monkeypatch.setattr(fleet_mod.progress, "clear", lambda: calls.append(("progress-clear",)))
    monkeypatch.setattr(fleet_mod.applied, "clear", lambda: calls.append(("applied-clear",)))
    paths = SimpleNamespace(virsh_bin="virsh", libvirt_uri="qemu+unix:///session?socket=/s")
    monkeypatch.setattr(fleet_mod, "get_settings", lambda: SimpleNamespace(paths=paths))
    monkeypatch.setattr(fleet_mod.shutil, "which", lambda name: f"/bin/{name}")
    return calls


def test_nuke_on_macos_starts_a_session_daemon_when_libvirt_is_down_then_sweeps(monkeypatch):
    calls = _nuke_host(monkeypatch, "macos", [(False, "Failed to connect socket"), (True, "")])

    assert fleet_mod.cmd_nuke(SimpleNamespace()) == 0

    assert calls == [
        ("run", "virsh", "--connect", "qemu:///session", "list"),
        ("down",),
        ("sweep",),
        ("progress-clear",),
        ("applied-clear",),
    ]


def test_nuke_session_daemon_start_overrides_a_disabled_libvirt_autostart(monkeypatch):
    _nuke_host(monkeypatch, "macos", [(False, "Failed to connect socket"), (True, "")])
    monkeypatch.setenv("LIBVIRT_AUTOSTART", "0")
    monkeypatch.setenv("SIM_SLOT", "7")
    envs: list[dict[str, str]] = []
    monkeypatch.setattr(
        fleet_mod, "run", lambda *a, **k: envs.append(k.get("env") or {}) or subprocess.CompletedProcess(a, 0, "", "")
    )

    assert fleet_mod.cmd_nuke(SimpleNamespace()) == 0

    assert [(e.get("LIBVIRT_AUTOSTART"), e.get("SIM_SLOT")) for e in envs] == [("1", "7")]


def test_nuke_refuses_and_clears_nothing_when_libvirt_stays_unreachable_on_macos(monkeypatch):
    calls = _nuke_host(monkeypatch, "macos", [(False, "Failed to connect socket"), (False, "still down")])

    assert fleet_mod.cmd_nuke(SimpleNamespace()) == 1

    assert calls == [("run", "virsh", "--connect", "qemu:///session", "list")]


def test_nuke_on_linux_refuses_without_starting_a_daemon_when_libvirt_is_unreachable(monkeypatch):
    calls = _nuke_host(monkeypatch, "linux", [(False, "Permission denied")])

    assert fleet_mod.cmd_nuke(SimpleNamespace()) == 1

    assert calls == []


def test_nuke_runs_without_a_libvirt_check_on_a_host_without_virsh(monkeypatch):
    calls = _nuke_host(monkeypatch, "linux", [])
    monkeypatch.setattr(fleet_mod.shutil, "which", lambda name: None)

    assert fleet_mod.cmd_nuke(SimpleNamespace()) == 0

    assert calls == [("down",), ("sweep",), ("progress-clear",), ("applied-clear",)]
