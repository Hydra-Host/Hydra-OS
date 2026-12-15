from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import local.config as cfg
import pytest
from local.seed.overlay import ACTIVE_OVERLAY

_SQL_SEED = Path(__file__).resolve().parents[1] / "sql-seed"
_FIXTURE_FLEET = Path(__file__).resolve().parent / "fixtures" / "fleet.yml"
_FIXTURE_OVERLAY = Path(__file__).resolve().parent / "fixtures/active-overlay.json"


def _load(filename: str):
    mod_name = filename.replace("-", "_").removesuffix(".py")
    spec = importlib.util.spec_from_file_location(mod_name, _SQL_SEED / filename)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def state_root(tmp_path, monkeypatch):
    monkeypatch.setenv("LOCAL_FLEET_PATH", str(_FIXTURE_FLEET))
    monkeypatch.setenv("LOCAL_STATE", str(tmp_path))
    cfg.get_settings.cache_clear()
    return tmp_path


def _remove(root: Path, *keys: str, api_version: str | None = None) -> None:
    path = root / ACTIVE_OVERLAY
    path.parent.mkdir(parents=True)
    doc = json.loads(_FIXTURE_OVERLAY.read_text())
    if api_version is not None:
        doc["apiVersion"] = api_version
    doc["layers"][0]["overlay"]["remove"] = []
    doc["layers"][1]["overlay"]["remove"] = list(keys)
    path.write_text(json.dumps(doc))


def _statement(sql: str, comment: str) -> str:
    start = sql.index(comment)
    return sql[start : sql.index(";\n", start) + 1]


def test_no_active_overlay_updates_every_seeded_row(state_root):
    for gen in ("46-prefixes.py", "47-vrfs-vlan-groups.py", "48-vlans-ip-ranges.py"):
        assert "ON CONFLICT DO NOTHING" not in _load(gen).generate()


def test_a_removed_vlan_is_inserted_once_and_its_siblings_still_update(state_root):
    _remove(state_root, "vlan/data@zone-0")
    sql = _load("48-vlans-ip-ranges.py").generate()
    assert _statement(sql, "-- VLAN sim-zone-sim-data").endswith("ON CONFLICT DO NOTHING;")
    assert "DO UPDATE SET" in _statement(sql, "-- VLAN sim-zone-sim-management")


def test_an_overlay_with_the_legacy_tag_still_applies(state_root):
    _remove(state_root, "vlan/data@zone-0", api_version="brokkr.scenario/v1")
    sql = _load("48-vlans-ip-ranges.py").generate()
    assert _statement(sql, "-- VLAN sim-zone-sim-data").endswith("ON CONFLICT DO NOTHING;")


def test_an_overlay_with_an_unknown_tag_is_refused(state_root):
    _remove(state_root, "vlan/data@zone-0", api_version="hydraos.scenario/v2")
    with pytest.raises(ValueError, match=r"not a hydraos\.scenario/v1 ActiveOverlay file"):
        _load("48-vlans-ip-ranges.py").generate()


def test_a_removed_ip_range_is_inserted_once(state_root):
    _remove(state_root, "ip-range/primary-admin@zone-0")
    sql = _load("48-vlans-ip-ranges.py").generate()
    assert _statement(sql, "-- IP range sim-admin-pool").endswith("ON CONFLICT DO NOTHING;")
    assert "DO UPDATE SET" in _statement(sql, "-- IP range sim-bmc-admin-pool")


def test_a_removed_vrf_is_inserted_once_and_the_vlan_groups_still_update(state_root):
    _remove(state_root, "vrf/default")
    sql = _load("47-vrfs-vlan-groups.py").generate()
    assert _statement(sql, "-- org-scoped VRF").endswith("ON CONFLICT DO NOTHING;")
    assert "DO UPDATE SET" in _statement(sql, "-- VLAN group for zone")


def test_a_removed_vlan_group_is_inserted_once(state_root):
    _remove(state_root, "vlan-group/default@zone-0")
    sql = _load("47-vrfs-vlan-groups.py").generate()
    assert _statement(sql, "-- VLAN group for zone").endswith("ON CONFLICT DO NOTHING;")


def test_a_removed_prefix_is_inserted_once_and_the_other_prefix_still_updates(state_root):
    _remove(state_root, "prefix/management@zone-0")
    sql = _load("46-prefixes.py").generate()
    assert _statement(sql, "-- management prefix").endswith("ON CONFLICT DO NOTHING;")
    assert "DO UPDATE SET" in _statement(sql, "-- primary prefix")
