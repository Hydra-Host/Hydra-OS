from __future__ import annotations

import os

import local.config as cfg
import pytest
from local import host_ledger, network

_VALID_ZONE_ID = "00000000-0000-0000-0000-aaaaaaaa0001"

_HOST_STUBS = {
    "LOCAL_QEMU_EMULATOR": "/nonexistent/ci/qemu-system",
    "LOCAL_EDK2_CODE_PATH": "/nonexistent/ci/edk2-code.fd",
    "LOCAL_EDK2_VARS_TEMPLATE_PATH": "/nonexistent/ci/edk2-vars.fd",
    "LOCAL_ACCEL": "kvm",
}

_LEAKABLE_PREFIXES = ("BRIDGE_", "SIM_", "LOCAL_", "LOCA_", "HUB_", "UFM_SIM_")
_LEAKABLE_EXACT = ("CACHE_TTL_SECONDS",)

_SETTINGS_CLASSES = (
    cfg.Settings,
    cfg.PathsSettings,
    cfg.StateSettings,
    cfg.BridgeSettings,
    cfg.HubSettings,
    cfg.SimSettings,
    cfg.StoresSettings,
    cfg.RuntimeSettings,
    cfg.UfmSimSettings,
)


@pytest.fixture(autouse=True)
def isolate_config(monkeypatch):
    for klass in _SETTINGS_CLASSES:
        new_config = dict(klass.model_config)
        new_config["env_file"] = None
        monkeypatch.setattr(klass, "model_config", new_config)

    for key in list(os.environ):
        if key in _LEAKABLE_EXACT or any(key.startswith(p) for p in _LEAKABLE_PREFIXES):
            monkeypatch.delenv(key, raising=False)

    monkeypatch.setenv("BRIDGE_ZONE_ID", _VALID_ZONE_ID)
    for key, val in _HOST_STUBS.items():
        monkeypatch.setenv(key, val)

    cfg.get_settings.cache_clear()
    yield
    cfg.get_settings.cache_clear()


@pytest.fixture(autouse=True)
def isolate_host_ledger(monkeypatch, tmp_path):
    slot_ledger = host_ledger.ledger_path
    monkeypatch.setattr(
        host_ledger,
        "ledger_path",
        lambda state=None: slot_ledger(state) if state else tmp_path / "host-ledger" / "host-state.json",
    )


@pytest.fixture(autouse=True)
def isolate_sys_net(monkeypatch, tmp_path):
    monkeypatch.setattr(network, "SYS_NET", tmp_path / "sys-class-net")
