import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from pc_config import REPO_ROOT, isolated_overlays

pytestmark = pytest.mark.requires_host

LOCAL_NIX = REPO_ROOT / "devenv.local.nix"
SIM_ATTACH = REPO_ROOT / "apps" / "local-sim" / "scripts" / "ci" / "sim-attach.sh"


@pytest.fixture
def fleet_for():
    def _render(slot: int, nodes: int | None = None) -> dict:
        count = f"stack.fleetNodeCount = {nodes};" if nodes else ""
        with isolated_overlays({LOCAL_NIX: f"{{ stack.slot = {slot}; {count} }}\n"}):
            out = subprocess.run(
                ["devenv", "eval", "fleet"],
                cwd=REPO_ROOT,
                capture_output=True,
                text=True,
                check=True,
            )
        return json.loads(out.stdout)["fleet"]

    return _render


def test_slot0_fleet_unchanged(fleet_for):
    f = fleet_for(0)
    assert f["network"]["cidr"] == "192.168.200.0/24"
    assert f["network"]["bmc_cidr"] == "192.168.105.0/24"
    assert sorted(f["zones"]["sim-zone"]["nodes"]) == ["cpu-1", "cpu-2", "cpu-3", "cpu-4"]
    assert f["zones"]["sim-zone"]["nodes"]["cpu-1"]["ipmi_mac"] == "52:54:00:bc:00:01"
    assert "console_port" not in f["zones"]["sim-zone"]["nodes"]["cpu-1"]


def test_slot2_fleet(fleet_for):
    f = fleet_for(2)
    assert f["network"]["cidr"] == "192.168.202.0/24"
    assert f["network"]["bmc_cidr"] == "192.168.107.0/24"
    nodes = f["zones"]["sim-zone"]["nodes"]
    assert list(nodes) == ["s2-cpu-1"]
    assert nodes["s2-cpu-1"]["ipmi_mac"] == "52:54:00:bc:02:01"
    assert nodes["s2-cpu-1"]["data_mac"] == "52:54:00:da:02:01"
    assert nodes["s2-cpu-1"]["console_port"] == 21060


def test_slot10_mac_hex_is_lowercase(fleet_for):
    f = fleet_for(10)
    node = f["zones"]["sim-zone"]["nodes"]["s10-cpu-1"]
    assert node["ipmi_mac"] == f"52:54:00:bc:{10:02x}:01"


def test_fleet_node_count_override(fleet_for):
    f = fleet_for(3, nodes=4)
    nodes = f["zones"]["sim-zone"]["nodes"]
    assert sorted(nodes) == ["s3-cpu-1", "s3-cpu-2", "s3-cpu-3", "s3-cpu-4"]
    assert nodes["s3-cpu-4"]["ipmi_mac"] == "52:54:00:bc:03:04"
    assert nodes["s3-cpu-4"]["console_port"] == 21563


@pytest.mark.parametrize("count", [1, 2, 3, 4])
def test_attach_overlay_renders_only_the_requested_slot0_nodes(count):
    overlay = subprocess.run(
        ["bash", str(SIM_ATTACH), "overlay"],
        env={**os.environ, "SIM_SLOT": "0", "ATTACH_NODE_COUNT": str(count)},
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    with isolated_overlays({LOCAL_NIX: overlay}):
        out = subprocess.run(
            ["devenv", "eval", "fleet"],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
            check=True,
        )
    nodes = json.loads(out.stdout)["fleet"]["zones"]["sim-zone"]["nodes"]
    enabled = sorted(name for name, node in nodes.items() if node.get("enable", True))
    assert enabled == [f"cpu-{index}" for index in range(1, count + 1)]
