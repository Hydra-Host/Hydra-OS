"""IPMI sensors the local BMC publishes for the device-monitoring charts."""

from pathlib import Path

# Raw byte equals the reading: both SDRs are linear with M=1 and B=0.
SYSTEM_TEMP_CELSIUS = 32
CPU_UTILIZATION_PERCENT = 17

_HEX = Path(__file__).with_name("bmc_sensors.sdr.hex")
_SCAN = "000111111000000 000111111000000 000111111000000 000111111000000"


def sdr_records() -> list[bytes]:
    """Compiled main SDRs (bmc_sensors.sdrs). A blank line separates records."""
    records: list[bytes] = []
    current = bytearray()
    for line in _HEX.read_text().splitlines():
        stripped = line.strip()
        if not stripped:
            if current:
                records.append(bytes(current))
                current = bytearray()
            continue
        current.extend(int(part, 16) for part in stripped.split())
    if current:
        records.append(bytes(current))
    return records


def ipmi_sim_emu() -> str:
    """Emulator commands for the BMC.

    ipmitool sensor list reads the main SDR repository, so the MC stays
    ``no-device-sdrs`` and the records are added with ``main_sdr_add``.
    """
    sdrs = "".join(
        "main_sdr_add 0x20 " + " ".join(f"0x{byte:02x}" for byte in record) + "\n" for record in sdr_records()
    )
    return (
        "mc_setbmc 0x20\n"
        "mc_add 0x20 0 no-device-sdrs 0x23 9 8 0x9f 0x1291 0xf02\n"
        "sel_enable 0x20 1000 0x0a\n"
        "sensor_add 0x20 0 1 0x01 0x01\n"
        f"sensor_set_value 0x20 0 1 {SYSTEM_TEMP_CELSIUS} 0\n"
        f"sensor_set_event_support 0x20 0 1 enable scanning per-state {_SCAN}\n"
        "sensor_add 0x20 0 2 0x0b 0x01\n"
        f"sensor_set_value 0x20 0 2 {CPU_UTILIZATION_PERCENT} 0\n"
        f"sensor_set_event_support 0x20 0 2 enable scanning per-state {_SCAN}\n"
        f"{sdrs}"
        "mc_enable 0x20\n"
    )
