"""Names the sim gives the resources it creates on the host, each with its pre-rebrand name.

A host that ran the sim before the rebrand still carries the old names: new resources take the
new name, every ownership check accepts both, and every cleanup removes both."""

from __future__ import annotations

MANAGED_TAG = "hydraos-local"
LEGACY_MANAGED_TAG = "brokkr-local"

DOMAIN_NS = "https://hydraos.local/sim/v1"
LEGACY_DOMAIN_NS = "https://brokkr.local/sim/v1"

DATA_BRIDGE = "br-hydraos"
LEGACY_DATA_BRIDGE = "br-brokkr"

NETWORK_NAME = "hydraos-net"
LEGACY_NETWORK_NAME = "brokkr-net"

BOOTPTAB_MARKER = "hydraos-slot"
LEGACY_BOOTPTAB_MARKER = "brokkr-slot"


def slot_name(base: str, slot: int) -> str:
    """Slot 0 keeps the unsuffixed name; every other slot appends ``-s<slot>``."""
    return base if slot == 0 else f"{base}-s{slot}"


def legacy_data_bridge(bridge: str) -> str | None:
    """The pre-rebrand name of ``bridge``, or None when it is not a sim bridge name."""
    if bridge == DATA_BRIDGE or bridge.startswith(f"{DATA_BRIDGE}-"):
        return LEGACY_DATA_BRIDGE + bridge[len(DATA_BRIDGE) :]
    return None


def canonical_data_bridge(bridge: str) -> str:
    """``bridge`` under its current name, so both names of one slot's bridge compare equal."""
    if bridge == LEGACY_DATA_BRIDGE or bridge.startswith(f"{LEGACY_DATA_BRIDGE}-"):
        return DATA_BRIDGE + bridge[len(LEGACY_DATA_BRIDGE) :]
    return bridge


def canonical_network_name(name: str) -> str:
    return NETWORK_NAME if name == LEGACY_NETWORK_NAME else name


def bootptab_markers(slot: int) -> tuple[str, str]:
    """(current, legacy) marker of this slot's ``/etc/bootptab`` section."""
    return f"{BOOTPTAB_MARKER}-{slot}", f"{LEGACY_BOOTPTAB_MARKER}-{slot}"
