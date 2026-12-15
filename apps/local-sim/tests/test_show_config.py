from __future__ import annotations

from local import show_config
from local.config import Settings
from rich.console import Console


def test_show_config_lists_every_settings_section():
    assert set(show_config._SUBMODEL_ORDER) == set(Settings.model_fields)


def test_show_config_prints_the_ufm_sim_knobs(monkeypatch):
    monkeypatch.setenv("UFM_SIM_ENABLED", "true")
    console = Console(record=True, width=200)
    console.print(show_config._build_tree(Settings(), show_secrets=False))
    out = console.export_text()
    assert "ufm_sim" in out
    assert "enabled: True  [env]" in out
    assert "zone_id: (unset)  [default]" in out
