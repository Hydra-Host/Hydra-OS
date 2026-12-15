from __future__ import annotations

import shutil
import subprocess
import tempfile
from pathlib import Path

import pytest
from local import bmc_metrics
from local.bmc_metrics import CPU_UTILIZATION_PERCENT, SYSTEM_TEMP_CELSIUS, ipmi_sim_emu, sdr_records


def _id_string(record: bytes) -> str:
    for index, byte in enumerate(record):
        if byte & 0xC0 != 0xC0:
            continue
        length = byte & 0x3F
        if index + 1 + length == len(record):
            return record[index + 1 :].decode("ascii")
    raise AssertionError("SDR record has no id string")


def test_sim_emu_publishes_system_temp_and_cpu_utilization():
    emu = ipmi_sim_emu()
    assert SYSTEM_TEMP_CELSIUS == 32
    assert CPU_UTILIZATION_PERCENT == 17
    assert f"sensor_set_value 0x20 0 1 {SYSTEM_TEMP_CELSIUS} 0\n" in emu
    assert f"sensor_set_value 0x20 0 2 {CPU_UTILIZATION_PERCENT} 0\n" in emu
    assert emu.count("enable scanning") == 2
    assert "no-device-sdrs" in emu
    records = sdr_records()
    assert [record[7] for record in records] == [1, 2]
    assert [_id_string(record) for record in records] == ["System Temp", "CPU Utilization"]


def test_compiled_sdr_matches_sdrcomp():
    sdrcomp = shutil.which("sdrcomp")
    if sdrcomp is None:
        pytest.skip("sdrcomp is not installed")
    source = Path(bmc_metrics.__file__).with_name("bmc_sensors.sdrs")
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "sensors.sdr"
        subprocess.check_call([sdrcomp, "-r", "-o", str(out), str(source)])
        assert out.read_bytes() == b"".join(sdr_records())
