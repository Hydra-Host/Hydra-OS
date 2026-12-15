"""Sim InfiniBand seed SQL: each VM's synthetic IB port and the zone typing the ufm plugin acts on.

Both converge in either direction of the ``ufmSim.enable`` knob: a reseed with the knob on retires
the ``ib0`` port and types the ufm zone, one with the knob off retires ``mlx5_0`` and untypes it."""

from __future__ import annotations

from collections.abc import Iterable

from local.sqlemit import q

IB_PORT_DESCRIPTION = "Sim InfiniBand / RDMA port"
LEGACY_PORT_NAME = "ib0"
# The ufm plugin reads GUIDs only from interfaces named mlx5_*, the name ib_data discovery gives a real HCA port.
UFM_PORT_NAME = "mlx5_0"

_EAST_WEST = "'INFINIBAND'::\"ZoneEastWestNetworkType\""
_MANAGER = "'BROKKR'::\"ZoneInfinibandPartitionManager\""


def ib_port_name(*, ufm: bool) -> str:
    return UFM_PORT_NAME if ufm else LEGACY_PORT_NAME


def ib_guid(ipmi_mac: str, *, sysfs: bool) -> str:
    """A GUID unique per VM, derived from its BMC MAC. ``sysfs`` gives the form discovery stores in an IB zone."""
    hex_digits = f"{ipmi_mac.replace(':', '').lower()}0000"
    if sysfs:
        return ":".join(hex_digits[i : i + 4] for i in range(0, 16, 4))
    return f"0x{hex_digits}"


def emit_ib_port(device_id: str, ipmi_mac: str, *, ufm: bool) -> str:
    return f"""INSERT INTO "Interface"
    (id, name, type, enabled, "macAddress", "mgmtOnly", "deviceId", description,
     "linkType", guid, "maxSpeedGbps", mtu, "portState",
     driver, operstate, "linkOperUp", "linkPhysicalUp", "markConnected", "updatedAt")
VALUES (gen_random_uuid(), {q(ib_port_name(ufm=ufm))}, 'INFINIBAND_HDR'::"InterfaceType", true,
    NULL, false, {q(device_id)}, {q(IB_PORT_DESCRIPTION)},
    'INFINIBAND'::"InterfaceLinkType", {q(ib_guid(ipmi_mac, sysfs=ufm))}, 200, 4092, 'ACTIVE',
    'mlx5_ib', 'up', true, true, true, NOW())
ON CONFLICT ("deviceId", name) WHERE "deletedAt" IS NULL DO UPDATE SET
    type = EXCLUDED.type, "mgmtOnly" = EXCLUDED."mgmtOnly", description = EXCLUDED.description,
    "linkType" = EXCLUDED."linkType", guid = EXCLUDED.guid, "maxSpeedGbps" = EXCLUDED."maxSpeedGbps",
    mtu = EXCLUDED.mtu, "portState" = EXCLUDED."portState",
    driver = EXCLUDED.driver, operstate = EXCLUDED.operstate,
    "linkOperUp" = EXCLUDED."linkOperUp", "linkPhysicalUp" = EXCLUDED."linkPhysicalUp",
    "markConnected" = EXCLUDED."markConnected", "updatedAt" = NOW();"""


def emit_retire_other_ib_port(device_ids: Iterable[str], *, ufm: bool) -> str:
    """Retire the seeded IB port under the name the other knob state uses, so a VM never shows two."""
    ids = ", ".join(q(d) for d in device_ids)
    return f"""UPDATE "Interface" SET "deletedAt" = NOW(), "updatedAt" = NOW()
WHERE "deviceId" IN ({ids}) AND name = {q(ib_port_name(ufm=not ufm))}
    AND description = {q(IB_PORT_DESCRIPTION)} AND "deletedAt" IS NULL;
"""


def emit_ufm_zone_typing(zone_id: str) -> str:
    return f"""-- simulated UFM on: the ufm plugin writes partitions only in an INFINIBAND zone it manages
UPDATE "Zone" SET
    "eastWestNetworkType" = {_EAST_WEST},
    "infinibandPartitionManager" = {_MANAGER},
    "updatedAt" = NOW()
WHERE id = {q(zone_id)}
    AND ("eastWestNetworkType" IS DISTINCT FROM {_EAST_WEST}
         OR "infinibandPartitionManager" IS DISTINCT FROM {_MANAGER});
"""


def emit_ufm_zone_untyping(zone_ids: Iterable[str]) -> str:
    """Back to the untyped zone ``45-zone`` creates. Only the exact pair the knob sets is cleared."""
    ids = ", ".join(q(z) for z in zone_ids)
    return f"""UPDATE "Zone" SET "eastWestNetworkType" = NULL, "infinibandPartitionManager" = NULL, "updatedAt" = NOW()
WHERE id IN ({ids}) AND "eastWestNetworkType" = {_EAST_WEST} AND "infinibandPartitionManager" = {_MANAGER};
"""
