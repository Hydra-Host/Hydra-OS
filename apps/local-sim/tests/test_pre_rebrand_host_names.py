"""The upgrade path of a host that ran the sim before the rebrand: the data-plane bridge, the
bootptab section and the interface-name limit every slot's names must fit."""

from __future__ import annotations

import subprocess
from types import SimpleNamespace

import pytest
from local import host_ledger
from local import network as network_mod
from local.host_ledger import LedgerEntry
from local.host_names import (
    DATA_BRIDGE,
    LEGACY_DATA_BRIDGE,
    bootptab_markers,
    canonical_data_bridge,
    legacy_data_bridge,
    slot_name,
)

IFNAMSIZ = 15
SLOTS = range(47)


@pytest.mark.parametrize("base", [DATA_BRIDGE, LEGACY_DATA_BRIDGE])
def test_every_slots_bridge_name_fits_a_linux_interface_name(base):
    assert max(len(slot_name(base, slot)) for slot in SLOTS) <= IFNAMSIZ


def test_every_ci_carrier_link_fits_a_linux_interface_name():
    assert max(len(f"dmy-hydraos-s{slot}") for slot in range(33)) <= IFNAMSIZ


@pytest.mark.parametrize("slot", [0, 1, 46])
def test_both_names_of_a_slots_bridge_canonicalise_to_the_current_one(slot):
    current = slot_name(DATA_BRIDGE, slot)
    assert legacy_data_bridge(current) == slot_name(LEGACY_DATA_BRIDGE, slot)
    assert canonical_data_bridge(slot_name(LEGACY_DATA_BRIDGE, slot)) == current
    assert canonical_data_bridge(current) == current


@pytest.mark.parametrize("bridge", ["br-operator", "br-hydraosx", "virbr0"])
def test_a_bridge_the_sim_does_not_name_has_no_legacy_twin(bridge):
    assert legacy_data_bridge(bridge) is None
    assert canonical_data_bridge(bridge) == bridge


@pytest.fixture
def calls(monkeypatch):
    seen: list[tuple] = []

    def record(*a, **_k):
        seen.append(a)
        return subprocess.CompletedProcess(a, 0, "", "")

    monkeypatch.setattr(network_mod, "sudo_priv", record)
    return seen


def _legacy_bridge(*taps: str) -> None:
    (network_mod.SYS_NET / LEGACY_DATA_BRIDGE / "bridge").mkdir(parents=True)
    for tap in taps:
        (network_mod.SYS_NET / LEGACY_DATA_BRIDGE / "brif" / tap).mkdir(parents=True)


def test_bring_up_retires_the_pre_rebrand_bridge_and_moves_its_taps(calls):
    _legacy_bridge("vnet1", "vnet0")
    host_ledger.record(LedgerEntry("bridge-nat", "10.10.0.0/24", LEGACY_DATA_BRIDGE))
    fleet = SimpleNamespace(network=SimpleNamespace(cidr="192.168.200.0/24"))

    network_mod.ensure_data_plane_bridge(fleet)

    assert calls == [
        ("bridge-del", LEGACY_DATA_BRIDGE, "192.168.200.0/24", "10.10.0.0/24"),
        ("bridge-ensure", DATA_BRIDGE, "192.168.200.1", "24"),
        ("bridge-nat", DATA_BRIDGE, "192.168.200.0/24"),
        ("bridge-attach", DATA_BRIDGE, "vnet0"),
        ("bridge-attach", DATA_BRIDGE, "vnet1"),
    ]
    assert host_ledger.read() == [LedgerEntry("bridge-nat", "192.168.200.0/24", DATA_BRIDGE)]


def test_bring_up_without_a_pre_rebrand_bridge_deletes_nothing(calls):
    network_mod.ensure_data_plane_bridge(SimpleNamespace(network=SimpleNamespace(cidr="192.168.200.0/24")))

    assert [c[0] for c in calls] == ["bridge-ensure", "bridge-nat"]


def test_a_failed_retirement_stops_bring_up_before_the_new_bridge_claims_the_gateway(monkeypatch):
    _legacy_bridge("vnet0")

    calls: list[tuple[str, ...]] = []

    def refuse(verb, *args, **_k):
        calls.append((verb, *args))
        return subprocess.CompletedProcess((verb, *args), 1, "", "Device or resource busy\n")

    monkeypatch.setattr(network_mod, "sudo_priv", refuse)
    host_ledger.record(LedgerEntry("bridge-nat", "10.10.0.0/24", LEGACY_DATA_BRIDGE))

    with pytest.raises(RuntimeError, match=LEGACY_DATA_BRIDGE):
        network_mod.ensure_data_plane_bridge(SimpleNamespace(network=SimpleNamespace(cidr="192.168.200.0/24")))
    assert [c[:2] for c in calls] == [("bridge-del", LEGACY_DATA_BRIDGE)]
    assert host_ledger.read() == [LedgerEntry("bridge-nat", "10.10.0.0/24", LEGACY_DATA_BRIDGE)]


@pytest.fixture
def bootptab(monkeypatch, tmp_path):
    path = tmp_path / "bootptab"
    monkeypatch.setattr(network_mod, "BOOTPTAB_PATH", path)
    settings = SimpleNamespace(sim=SimpleNamespace(slot=2), state=SimpleNamespace(run_dir=tmp_path / "run"))
    monkeypatch.setattr(network_mod, "get_settings", lambda: settings)
    monkeypatch.setattr(network_mod, "render_bootptab_section", lambda fleet, slot: "")
    return path


MARKER, LEGACY_MARKER = bootptab_markers(2)
LEGACY_SIBLING = bootptab_markers(20)[1]


def _section(marker: str) -> str:
    return f"# >>> {marker}\n# <<< {marker}\n"


def test_writing_the_bootptab_section_drops_the_pre_rebrand_one(bootptab, calls):
    bootptab.write_text(_section(LEGACY_MARKER))

    network_mod.write_bootptab(SimpleNamespace(network=SimpleNamespace(cidr="192.168.200.0/24")))

    assert [c[:2] for c in calls] == [
        ("bootptab-section-install", MARKER),
        ("bootptab-section-remove", LEGACY_MARKER),
    ]


def test_removing_the_bootptab_section_removes_both_names(bootptab, calls):
    bootptab.write_text(_section(MARKER) + _section(LEGACY_MARKER))

    network_mod.remove_bootptab()

    assert calls == [("bootptab-section-remove", MARKER), ("bootptab-section-remove", LEGACY_MARKER)]


def test_a_sibling_slots_pre_rebrand_section_is_left_alone(bootptab, calls):
    bootptab.write_text(_section(LEGACY_SIBLING))

    network_mod.remove_bootptab()

    assert calls == []
