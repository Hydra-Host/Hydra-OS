from __future__ import annotations

import fnmatch
import json

import pytest
import yaml
from local import device_atoms as da
from local.derived import sim_device_uuid
from local.schema import Fleet
from local.zones import BRIDGE_ORDINAL_BASE, bridge_device_uuid, zone_uuid

Z0 = zone_uuid(0)
Z1 = zone_uuid(1)
DEV1, DEV2, DEV3, DEV4 = (sim_device_uuid(i) for i in range(4))
UUID5_ID = "1055bac6-da85-5fb2-8fec-2c8eab46b22b"


class _FakeRedis:
    def __init__(self, data: dict[str, str] | None = None):
        self.data = dict(data or {})
        self.evals: list[tuple[str, str]] = []

    def scan_iter(self, match: str, count: int = 10):
        for key in sorted(self.data):
            if fnmatch.fnmatchcase(key, match):
                yield key

    def get(self, key: str):
        return self.data.get(key)

    def delete(self, *keys: str) -> int:
        return sum(1 for key in keys if self.data.pop(key, None) is not None)

    def eval(self, script: str, numkeys: int, *args: str) -> int:
        assert script == da.CAS_DELETE_LUA
        assert numkeys == 1
        key, expected = args
        self.evals.append((key, expected))
        if self.data.get(key) == expected:
            del self.data[key]
            return 1
        return 0


class _BytesFakeRedis(_FakeRedis):
    def scan_iter(self, match: str, count: int = 10):
        for key in super().scan_iter(match, count):
            yield key.encode()

    def get(self, key: bytes | str):
        value = super().get(key.decode() if isinstance(key, bytes) else key)
        return None if value is None else value.encode()


def _atoms(zone: str, device_id: str, *, pointers: list[str] | None = None) -> dict[str, str]:
    prefix = f"{zone}:device:{device_id}:"
    data = {f"{prefix}{suffix}": "{}" for suffix in da.MANAGED_SUFFIXES}
    if pointers is not None:
        data[f"{prefix}pointers"] = json.dumps(pointers)
    return data


def _fleet(nodes: str, zones: str = "") -> Fleet:
    return Fleet.model_validate(
        yaml.safe_load(
            "network: {name: hydraos-net, cidr: 192.168.200.0/24, domain: sim.local, bmc_cidr: 192.168.105.0/24}\n"
            "defaults: {cpus: 2, memory_mb: 4096, disk_gb: 40, arch: x86_64}\n"
            f"{zones}"
            f"nodes:\n{nodes}"
        )
    )


def test_pointer_owned_by_the_device_is_deleted():
    pointer = f"{Z0}:device:lookup:mac:52-54-00-da-00-03"
    r = _FakeRedis({**_atoms(Z0, DEV3, pointers=["device:lookup:mac:52-54-00-da-00-03"]), pointer: DEV3})

    counts = da.withdraw_device_atoms(r, Z0, DEV3)

    assert pointer not in r.data
    assert counts["pointers_deleted"] == 1
    assert r.evals == [(pointer, DEV3)]


def test_pointer_re_owned_by_another_device_is_kept():
    pointer = f"{Z0}:device:lookup:mac:52-54-00-da-00-03"
    r = _FakeRedis({**_atoms(Z0, DEV3, pointers=["device:lookup:mac:52-54-00-da-00-03"]), pointer: UUID5_ID})

    counts = da.withdraw_device_atoms(r, Z0, DEV3)

    assert r.data[pointer] == UUID5_ID
    assert counts["pointers_deleted"] == 0
    assert f"{Z0}:device:{DEV3}:device_record" not in r.data


def test_withdraw_deletes_managed_atoms_and_keeps_bridge_owned_keys():
    control = f"{Z0}:device:{DEV3}:lifecycle:power"
    r = _FakeRedis({**_atoms(Z0, DEV3, pointers=[]), control: "on"})

    counts = da.withdraw_device_atoms(r, Z0, DEV3)

    assert r.data == {control: "on"}
    assert counts == {"pointers_deleted": 0, "atoms_deleted": len(da.MANAGED_SUFFIXES)}


def test_missing_pointers_array_falls_back_to_a_lookup_sweep():
    mine = f"{Z0}:device:lookup:mac:52-54-00-da-00-03"
    theirs = f"{Z0}:device:lookup:mac:52-54-00-da-00-01"
    r = _FakeRedis({f"{Z0}:device:{DEV3}:device_record": "{}", mine: DEV3, theirs: DEV1})

    counts = da.withdraw_device_atoms(r, Z0, DEV3)

    assert r.data == {theirs: DEV1}
    assert counts["pointers_deleted"] == 1
    assert r.evals == [(mine, DEV3)]


def test_malformed_pointers_array_falls_back_to_a_lookup_sweep():
    mine = f"{Z0}:device:lookup:system_uuid:{UUID5_ID}"
    r = _FakeRedis({f"{Z0}:device:{DEV3}:pointers": '{"not": "a list"}', mine: DEV3})

    da.withdraw_device_atoms(r, Z0, DEV3)

    assert r.data == {}
    assert r.evals == [(mine, DEV3)]


def test_withdraw_limited_to_netplan_suffixes_keeps_the_record_and_pointers():
    pointer = f"{Z0}:device:lookup:mac:52-54-00-da-00-03"
    r = _FakeRedis({**_atoms(Z0, DEV3, pointers=["device:lookup:mac:52-54-00-da-00-03"]), pointer: DEV3})

    counts = da.withdraw_device_atoms(r, Z0, DEV3, suffixes=da.NETPLAN_SUFFIXES)

    assert da.NETPLAN_SUFFIXES == ("config:netplan:live", "config:netplan:deploy")
    assert counts == {"pointers_deleted": 0, "atoms_deleted": 2}
    assert r.evals == []
    assert r.data[pointer] == DEV3
    assert f"{Z0}:device:{DEV3}:device_record" in r.data
    assert f"{Z0}:device:{DEV3}:config:netplan:live" not in r.data


def test_withdraw_is_idempotent_on_an_empty_keyspace():
    r = _FakeRedis()

    assert da.withdraw_device_atoms(r, Z0, DEV3) == {"pointers_deleted": 0, "atoms_deleted": 0}
    assert da.withdraw_device_atoms(r, Z0, DEV3) == {"pointers_deleted": 0, "atoms_deleted": 0}
    assert r.data == {}


def test_live_seeded_atoms_excludes_seed_none_and_uses_the_node_zone():
    fleet = _fleet(
        "  - {name: cpu-1, ipmi_mac: '52:54:00:bc:00:01', data_mac: '52:54:00:da:00:01', zone: sim-zone}\n"
        "  - {name: onb-1, ipmi_mac: '52:54:00:bc:00:02', data_mac: '52:54:00:da:00:02', "
        "seed: commissioning, zone: sim-zone-1}\n"
        "  - {name: disc-1, ipmi_mac: '52:54:00:bc:00:03', data_mac: '52:54:00:da:00:03', "
        "seed: none, zone: sim-zone}\n",
        zones="zones:\n  - {index: 0, name: sim-zone}\n  - {index: 1, name: sim-zone-1}\n",
    )

    assert da.live_seeded_atoms(fleet) == {(Z0, DEV1), (Z1, DEV2)}


def test_scan_excludes_live_positions_and_retires_seed_none_and_tail():
    r = _FakeRedis({**_atoms(Z0, DEV1), **_atoms(Z0, DEV2), **_atoms(Z0, DEV3), **_atoms(Z0, DEV4)})

    assert da.scan_retired_sim_devices(r, {(Z0, DEV1), (Z0, DEV2)}) == [(Z0, DEV3), (Z0, DEV4)]


def test_scan_excludes_bridge_ordinals():
    r = _FakeRedis({**_atoms(Z0, bridge_device_uuid(BRIDGE_ORDINAL_BASE)), **_atoms(Z0, DEV3)})

    assert da.scan_retired_sim_devices(r, set()) == [(Z0, DEV3)]


def test_scan_ignores_uuid5_lookup_and_lock_keys():
    r = _FakeRedis(
        {
            **_atoms(Z0, UUID5_ID),
            f"{Z0}:device:lookup:mac:52-54-00-da-00-03": DEV3,
            f"{Z0}:lock:device:{DEV3}": "token",
            f"{Z0}:device:{DEV3}:lifecycle:power": "on",
        }
    )

    assert da.scan_retired_sim_devices(r, set()) == []


def test_scan_parses_the_zone_from_the_prefix_and_retires_the_old_zone_of_a_moved_node():
    r = _FakeRedis({**_atoms(Z0, DEV2), **_atoms(Z1, DEV2)})

    assert da.scan_retired_sim_devices(r, {(Z1, DEV2)}) == [(Z0, DEV2)]


def test_scan_anchors_on_a_stranded_pointers_array():
    r = _FakeRedis({f"{Z0}:device:{DEV4}:pointers": json.dumps(["device:lookup:mac:52-54-00-da-00-04"])})

    assert da.scan_retired_sim_devices(r, set()) == [(Z0, DEV4)]


def test_scan_and_withdrawal_give_the_same_outcome_on_a_bytes_client():
    pointer = f"{Z0}:device:lookup:mac:52-54-00-da-00-03"
    data = {
        **_atoms(Z0, DEV1),
        **_atoms(Z0, DEV3, pointers=["device:lookup:mac:52-54-00-da-00-03"]),
        pointer: DEV3,
    }
    text, raw = _FakeRedis(dict(data)), _BytesFakeRedis(dict(data))

    assert da.scan_retired_sim_devices(raw, {(Z0, DEV1)}) == da.scan_retired_sim_devices(text, {(Z0, DEV1)})
    assert da.scan_retired_sim_devices(raw, {(Z0, DEV1)}) == [(Z0, DEV3)]
    assert da.withdraw_device_atoms(raw, Z0, DEV3) == da.withdraw_device_atoms(text, Z0, DEV3)
    assert raw.data == text.data == _atoms(Z0, DEV1)
    assert raw.evals == [(pointer, DEV3)]


def test_lookup_sweep_compares_bytes_replies_as_text():
    mine = f"{Z0}:device:lookup:mac:52-54-00-da-00-03"
    theirs = f"{Z0}:device:lookup:mac:52-54-00-da-00-01"
    r = _BytesFakeRedis({f"{Z0}:device:{DEV3}:device_record": "{}", mine: DEV3, theirs: DEV1})

    counts = da.withdraw_device_atoms(r, Z0, DEV3)

    assert r.data == {theirs: DEV1}
    assert counts["pointers_deleted"] == 1
    assert r.evals == [(mine, DEV3)]


def _netplan_atom(*addresses: str) -> str:
    ethernets = {"eth0": {"addresses": list(addresses), "nameservers": {"addresses": ["1.1.1.1"]}}}
    netplan = yaml.safe_dump({"network": {"version": 2, "ethernets": ethernets}})
    return json.dumps({"status": "ok", "value": {"yaml": netplan}, "written_at": 1, "request_id": None})


@pytest.mark.parametrize(
    ("atom", "stale"),
    [
        (_netplan_atom("192.168.200.10/24"), False),
        (_netplan_atom(), False),
        (_netplan_atom("10.10.0.10/24"), True),
        (_netplan_atom("192.168.200.10/24", "10.10.0.10/24"), True),
        (json.dumps({"status": "failed", "reason": "x", "written_at": 1, "request_id": None}), True),
        ("network: {version: 2}", True),
        (json.dumps({"status": "ok", "value": {"yaml": "network: [eth0]"}}), True),
        (json.dumps({"status": "ok", "value": {"yaml": "network: {ethernets: {eth0: {addresses: [10]}}}"}}), True),
    ],
    ids=["inside", "dhcp", "outside", "mixed", "failed", "raw-yaml", "no-mapping", "non-string-address"],
)
def test_stale_netplan_suffixes_judges_each_atom_against_the_desired_cidr(atom, stale):
    r = _BytesFakeRedis({f"{Z0}:device:{DEV1}:config:netplan:live": atom})

    suffixes = da.stale_netplan_suffixes(r, Z0, DEV1, "192.168.200.0/24")

    assert suffixes == (("config:netplan:live",) if stale else ())


def test_stale_netplan_suffixes_names_only_the_phase_outside_the_cidr():
    r = _FakeRedis(
        {
            f"{Z0}:device:{DEV1}:config:netplan:live": _netplan_atom("192.168.200.10/24"),
            f"{Z0}:device:{DEV1}:config:netplan:deploy": _netplan_atom("10.10.0.10/24"),
        }
    )

    assert da.stale_netplan_suffixes(r, Z0, DEV1, "192.168.200.0/24") == ("config:netplan:deploy",)
    assert da.stale_netplan_suffixes(r, Z0, DEV2, "192.168.200.0/24") == ()
