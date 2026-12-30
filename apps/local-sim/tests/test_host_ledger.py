from __future__ import annotations

import subprocess
from types import SimpleNamespace

import pytest
from local import host_ledger
from local import network as network_mod
from local.config import StateSettings
from local.host_ledger import LedgerEntry


def _completed(returncode: int, stderr: str = "") -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess(args=[], returncode=returncode, stdout="", stderr=stderr)


def test_ledger_lives_in_the_slots_run_dir(tmp_path):
    state = StateSettings(LOCAL_STATE=tmp_path)

    assert host_ledger.ledger_path(state) == state.run_dir / "host-state.json"


def test_entry_is_recorded_before_the_privileged_add(monkeypatch):
    def refuse(verb, *args, **kw):
        raise subprocess.CalledProcessError(1, [verb, *args])

    monkeypatch.setattr(network_mod, "_lo_addrs", lambda: "")
    monkeypatch.setattr(network_mod, "sudo_priv", refuse)

    with pytest.raises(subprocess.CalledProcessError):
        network_mod.add_lo_alias("192.168.105.10")

    assert host_ledger.read() == [LedgerEntry("lo-alias", "192.168.105.10")]


def test_reject_route_and_bridge_nat_are_recorded_before_their_adds(monkeypatch):
    seen: list[list[LedgerEntry]] = []
    monkeypatch.setattr(network_mod, "sudo_priv", lambda *a, **k: seen.append(host_ledger.read()))
    fleet = SimpleNamespace(network=SimpleNamespace(cidr="192.168.200.7/24"))

    network_mod.add_bmc_reject_route("192.168.105.9/24")
    network_mod.ensure_data_plane_bridge(fleet)

    assert seen[0] == [LedgerEntry("bmc-route", "192.168.105.0/24")]
    assert LedgerEntry("bridge-nat", "192.168.200.0/24", "br-hydraos") in seen[-1]


def test_forget_removes_only_the_exact_entry():
    host_ledger.record(LedgerEntry("bridge-nat", "192.168.230.0/24", "br-hydraos"))
    host_ledger.record(LedgerEntry("bridge-nat", "192.168.230.0/24", "br-hydraos-s2"))

    host_ledger.forget(LedgerEntry("bridge-nat", "192.168.230.0/24", "br-hydraos-s2"))

    assert host_ledger.read() == [LedgerEntry("bridge-nat", "192.168.230.0/24", "br-hydraos")]


def test_record_is_idempotent():
    host_ledger.record(LedgerEntry("lo-alias", "192.168.105.10"))
    host_ledger.record(LedgerEntry("lo-alias", "192.168.105.10"))

    assert host_ledger.read() == [LedgerEntry("lo-alias", "192.168.105.10")]


@pytest.mark.parametrize("text", [None, "{not json", '{"kind": "lo-alias"}', '[{"kind": "bogus", "value": "x"}]'])
def test_a_missing_or_corrupt_ledger_reads_empty(text):
    path = host_ledger.ledger_path()
    if text is not None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    assert host_ledger.read() == []


def test_a_failed_alias_delete_keeps_its_entry_and_a_successful_one_forgets_it(monkeypatch):
    host_ledger.record(LedgerEntry("lo-alias", "192.168.105.10"))
    monkeypatch.setattr(network_mod, "_lo_addrs", lambda: "inet 192.168.105.10/32 scope host lo\n")
    monkeypatch.setattr(network_mod, "sudo_priv", lambda *a, **k: _completed(2, "RTNETLINK answers: busy"))

    assert network_mod.remove_lo_alias("192.168.105.10") is False
    assert host_ledger.read() == [LedgerEntry("lo-alias", "192.168.105.10")]

    monkeypatch.setattr(network_mod, "sudo_priv", lambda *a, **k: _completed(0))

    assert network_mod.remove_lo_alias("192.168.105.10") is True
    assert host_ledger.read() == []


def test_an_alias_the_host_no_longer_carries_leaves_the_ledger(monkeypatch):
    host_ledger.record(LedgerEntry("lo-alias", "192.168.105.10"))
    monkeypatch.setattr(network_mod, "_lo_addrs", lambda: "")
    monkeypatch.setattr(network_mod, "sudo_priv", lambda *a, **k: pytest.fail("nothing to delete"))

    assert network_mod.remove_lo_alias("192.168.105.10") is True
    assert host_ledger.read() == []


def test_a_failed_route_delete_for_a_route_already_gone_still_forgets_it(monkeypatch):
    host_ledger.record(LedgerEntry("bmc-route", "192.168.105.0/24"))
    monkeypatch.setattr(network_mod, "sudo_priv", lambda *a, **k: _completed(2, "RTNETLINK answers: No such process"))
    monkeypatch.setattr(network_mod, "reject_routes", lambda: [])

    assert network_mod.remove_bmc_reject_route("192.168.105.0/24") is True
    assert host_ledger.read() == []


def test_remove_bridge_nat_runs_nat_del_and_forgets_the_pair(monkeypatch):
    calls: list[tuple] = []
    host_ledger.record(LedgerEntry("bridge-nat", "172.30.0.0/24", "br-hydraos"))
    monkeypatch.setattr(network_mod, "sudo_priv", lambda *a, **k: calls.append(a) or _completed(0))

    assert network_mod.remove_bridge_nat("br-hydraos", "172.30.0.0/24") is True
    assert calls == [("nat-del", "br-hydraos", "172.30.0.0/24")]
    assert host_ledger.read() == []
