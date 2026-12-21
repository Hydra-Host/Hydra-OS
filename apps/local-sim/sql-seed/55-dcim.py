#!/usr/bin/env python
"""Generator: DCIM / Circuits / BGP / Tags test data for the sim fleet → SQL.

Decorates the per-VM servers (seeded by ``50-devices``) with a complete slice of infrastructure (racks, peer
devices, ports, cables, tags, ASNs/sessions, a circuit) so the DCIM/Circuits/BGP/Tags pages render real data.
Every row gets a deterministic uuid5 id (fully idempotent); numbered 55 (after ``50-devices``, before
``60-listing``)."""

from __future__ import annotations

import re
import uuid

from local.config import get_settings
from local.derived import sim_device_uuid
from local.schema import require_fleet
from local.seed.interfaces import data_nic_ref, data_nic_where
from local.seed.tags import emit_global_tag, emit_tag, emit_tag_assign
from local.sqlemit import emit_upsert, header, logs_to_stderr, q, qe, wrap_list
from local.zones import bridge_device_uuid, bridge_ordinal, zone_uuid

# Fixed namespace so uuid5 ids are stable across re-runs (no randomness — see module docstring).
_NS = uuid.UUID("5e0d1c00-0000-4000-8000-000000000000")


def did(label: str) -> str:
    """Deterministic id for a row this generator owns, keyed by a semantic label."""
    return str(uuid.uuid5(_NS, label))


def slugify(s: str) -> str:
    return re.sub(r"-+", "-", re.sub(r"[^a-z0-9]+", "-", s.lower())).strip("-")


# ── catalog data (kept inline; not derived from fleet.yml) ──────────────────────
MANUFACTURERS = ["Hydra OS", "NVIDIA", "Eaton", "Opengear", "Generic", "Motivair", "Juniper"]

# (manufacturer, name, title, email, phone, notes, ticketing portal, website)
MANUFACTURER_CONTACTS = [
    (
        "NVIDIA",
        "Taylor Example",
        "Technical Support Engineer",
        "nvidia-support@example.test",
        "+12025550120",
        "Local simulator technical support contact.",
        "https://support.example.test/nvidia",
        "https://nvidia.example.test",
    ),
    (
        "Eaton",
        "Jordan Example",
        "Account Manager",
        "eaton-sales@example.test",
        "+12025550121",
        "Local simulator sales contact.",
        None,
        "https://eaton.example.test",
    ),
]

# (manufacturer, model, formFactor, heightU, maxPowerW, description)
MODELS = [
    ("Hydra OS", "Sim Virtual Server", "2U", 2, 800, "Simulated bare-metal server (qemu)"),
    ("NVIDIA", "SN2201", "1U", 1, 150, "48-port 1GbE management / ToR switch"),
    ("Eaton", "9001-22313", "0U", 0, 17000, "Rack-mount PDU, 24x C13 outlets"),
    ("Opengear", "IM7248", "1U", 1, 30, "48-port serial console server (OOB)"),
    ("Generic", "LC-24 Patch Panel", "1U", 1, None, "24-port LC fiber patch panel"),
    ("Generic", "Cat6A-48 Patch Panel", "1U", 1, None, "48-port Cat6A copper patch panel"),
    ("Motivair", "ChilledDoor CDU-40", "0U", 0, 2000, "Rack-mount coolant distribution unit, 40kW"),
    ("Juniper", "MX204", "1U", 1, 400, "Compact edge/aggregation router"),
    ("Generic", "1U Cable Brush Panel", "1U", 1, None, "1U rack cable-management brush panel"),
    ("Generic", "2U Cable Brush Panel", "2U", 2, None, "2U rack cable-management brush panel"),
    ("Generic", "MPO-24 Breakout Panel", "1U", 1, None, "2x MPO-12 trunk to 24x LC breakout panel"),
]
SERVER_MODEL = ("Hydra OS", "Sim Virtual Server")

# (name, slug, color)
RACK_ROLES = [
    ("Compute", "compute", "3b82f6"),
    ("Network", "network", "06b6d4"),
    ("Power", "power", "64748b"),
    ("Mixed", "mixed", "a855f7"),
]

RACK_NAME = "SIM-R1"
RACK_ID = did(f"rack:{RACK_NAME}")
RACK_HEIGHT_U = 42  # shared by the Rack row + peer top-of-rack placement (must stay in sync)

# peer infra mounted alongside the servers (deviceName, manufacturer, model).
SWITCH = "sim-tor-1"
PDU = "sim-pdu-1"
CONSERVER = "sim-conserver-1"
PATCH = "sim-patch-1"
PEERS = [
    (SWITCH, "NVIDIA", "SN2201"),
    (PDU, "Eaton", "9001-22313"),
    (CONSERVER, "Opengear", "IM7248"),
]
# Fixed, clear of the swp1..swpN node range: a node and a patch cable sharing one port collide on
# CableTermination's (terminationType, terminationId) unique index.
PATCH_FRONT_SWP = 47
PATCH_REAR_SWP = 48
# Switch ports the role patch panels' front ports are cabled to, above every other fixed swp.
PATCH_PANEL_SWPS = (51, 52, 53)
# A 400G uplink the first server's BMC is mis-cabled to, so the cables list has a type-mismatch row.
UPLINK_400G_SWP = 49
# Cabled to the A side of the transit circuit, so a cable can land on a circuit termination.
CIRCUIT_SWP = 50

# Per-role facility devices (own DeviceRole + MTI child row) → per-role DCIM pages; distinct from PEERS above.
# (name, manufacturer, model, outletCount, ratedAmperage, voltageType, powerStatus)
ROLE_PDUS = [
    ("sim-pdu-a", "Eaton", "9001-22313", 24, 30, "208V", "On"),
    ("sim-pdu-b", "Eaton", "9001-22313", 42, 60, "415V", "Off"),
]

# (name, manufacturer, model, coolantType, ratedFlowRateLpm, ratedThermalCapacityKw, airflow, powerStatus)
ROLE_CDUS = [
    ("sim-cdu-a", "Motivair", "ChilledDoor CDU-40", "water", 120.0, 300, "FrontToRear", "On"),
    ("sim-cdu-b", "Motivair", "ChilledDoor CDU-40", "glycol", 90.5, 200, "RearToFront", "Off"),
]

# (name, manufacturer, model, switchRole, fabric, portCount, powerStatus)
ROLE_SWITCHES = [
    ("sim-switch-a", "NVIDIA", "SN2201", "leaf", "east-west", 48, "On"),
    ("sim-switch-b", "NVIDIA", "SN2201", "spine", "north-south", 48, "Off"),
]

# (name, manufacturer, model, routerType, bgpAsn, powerStatus)
ROLE_ROUTERS = [
    ("sim-router-a", "Juniper", "MX204", "edge", 64512, "On"),
    ("sim-router-b", "Juniper", "MX204", "border", 64513, "Off"),
]

# (name, manufacturer, model, brushMaterial, rackUnitHeight) — passive hardware, no powerStatus.
ROLE_RACK_BRUSHES = [
    ("sim-rackbrush-a", "Generic", "1U Cable Brush Panel", "nylon", 1),
    ("sim-rackbrush-b", "Generic", "1U Cable Brush Panel", "polypropylene", 1),
    ("sim-rackbrush-c", "Generic", "2U Cable Brush Panel", "nylon", 2),
    ("sim-rackbrush-old", "Generic", "1U Cable Brush Panel", "nylon", 1),
]

# (name, manufacturer, model, panelType, portCount, rackUnitHeight) — passive hardware, no powerStatus.
ROLE_PATCH_PANELS = [
    (PATCH, "Generic", "LC-24 Patch Panel", "fiber", 24, 1),
    ("sim-patchpanel-a", "Generic", "LC-24 Patch Panel", "fiber", 24, 1),
    ("sim-patchpanel-b", "Generic", "Cat6A-48 Patch Panel", "copper", 48, 1),
    ("sim-patchpanel-c", "Generic", "MPO-24 Breakout Panel", "fiber", 24, 1),
    ("sim-patchpanel-old", "Generic", "Cat6A-48 Patch Panel", "copper", 48, 1),
]

# Role patch panels with ports: (name, rear type, rear count, positions per rear, front type).
# Fronts map onto rear positions in order, so the MPO panel breaks each trunk out to 12 LC fronts.
PATCH_PANEL_PORTS = [
    ("sim-patchpanel-a", "LC", 24, 1, "LC"),
    ("sim-patchpanel-b", "RJ45", 48, 1, "RJ45"),
    ("sim-patchpanel-c", "MPO", 2, 12, "LC"),
]

# Rear-face Us under the peers. sim-rackbrush-c stays unracked for the "unracked" filter.
PASSIVE_RACK_UNITS = {
    "sim-patchpanel-a": RACK_HEIGHT_U - 4,
    "sim-patchpanel-b": RACK_HEIGHT_U - 5,
    "sim-patchpanel-c": RACK_HEIGHT_U - 6,
    "sim-rackbrush-a": RACK_HEIGHT_U - 7,
    "sim-rackbrush-b": RACK_HEIGHT_U - 8,
}

DECOMMISSIONED = ("sim-patchpanel-old", "sim-rackbrush-old")

# (name, color) — org-scoped tags.
TAGS = [
    ("Compute", "3b82f6"),
    ("Managed", "10b981"),
    ("Networking", "06b6d4"),
    ("Power", "64748b"),
    ("Cabling", "f59e0b"),
]

# (name, color) — global tags (organizationId NULL), named and slugged as in prod: the bridge firewall planner and
# netplan renderer match the oob / oob-upstream / bridge-primary slugs.
GLOBAL_TAGS = [
    ("OOB", "78716c"),
    ("OOB Upstream", "a8a29e"),
    ("Bridge Primary", "71717a"),
]


_BGP_SESSION_COLS = "id name status deviceId localAsnId remoteAsnId peerGroupId prefixListOutId"
_BGP_SESSION_UPDATE = "status deviceId localAsnId remoteAsnId peerGroupId prefixListOutId"


def _manufacturer_ref(name: str) -> str:
    return f'(SELECT id FROM "Manufacturer" WHERE name = {q(name)})'


def _model_ref(mfr: str, model: str) -> str:
    return f'(SELECT id FROM "DeviceModel" WHERE "manufacturerId" = {_manufacturer_ref(mfr)} AND model = {q(model)})'


def _nic_ref(i: int, name: str) -> str:
    """terminationId for a server NIC by name (50-devices minted its id randomly)."""
    return (
        f'(SELECT id FROM "Interface" WHERE "deviceId" = {q(sim_device_uuid(i))} '
        f'AND name = {q(name)} AND "deletedAt" IS NULL)'
    )


def _data_nic_ip_ref(i: int, mac: str) -> str:
    return (
        f'(SELECT a.id FROM "IpAddress" a JOIN "Interface" iface ON iface.id = a."interfaceId" '
        f"WHERE {data_nic_where(sim_device_uuid(i), mac, alias='iface')} LIMIT 1)"
    )


_DEVICE_COLS = "id name status role zoneId supplierId deviceModelId"


def _device(out: list[str], name: str, role: str, mfr: str, model: str, zone: str, org: str, refresh: str) -> None:
    """A Device row, supplier-scoped so the per-role DCIM page lists it. `status` never refreshes."""
    out.append(
        emit_upsert(
            "Device",
            "id name status role zoneId supplierId deviceModelId",
            [
                q(did(f"device:{name}")),
                q(name),
                qe("ACTIVE", "DeviceStatus"),
                qe(role, "DeviceRole"),
                q(zone),
                q(org),
                _model_ref(mfr, model),
            ],
            "id",
            update=refresh,
        )
    )


def _peer_device(out: list[str], name: str, mfr: str, model: str, zone_id: str, org_id: str) -> None:
    """A role=Server peer plus its empty `Server` row: the hub's server reads parse that row as required."""
    refresh = "name zoneId supplierId deviceModelId"
    _device(out, name, "Server", mfr, model, zone_id, org_id, refresh)
    _extension(out, "Server", name, "", [])


def _role_device(out: list[str], name: str, role: str, mfr: str, model: str, zone_id: str, org_id: str) -> None:
    """A facility device: a real DeviceRole."""
    refresh = "name role zoneId supplierId deviceModelId"
    _device(out, name, role, mfr, model, zone_id, org_id, refresh)


def _extension(out: list[str], table: str, name: str, cols: str, values: list) -> None:
    """A facility device's MTI child row, keyed one-to-one on its parent `Device`.

    The child's own id prefix is the lowercased table name; the parent `deviceId` closes the row.
    """
    row = [q(did(f"{table.lower()}:{name}")), *values, q(did(f"device:{name}"))]
    out.append(emit_upsert(table, f"id {cols} deviceId", row, "deviceId"))


def _rack_assign(out: list[str], device_sql: str, label: str, pos: int | None, face: str, height_u: int) -> None:
    """`pos=None` racks a 0U device: no unit, which the DB CHECK requires when `height_u` is 0.
    The NULL `deletedAt` revives a soft-deleted row on refresh: a device unracked in the sim is racked again."""
    position = "NULL" if pos is None else pos
    out.append(
        emit_upsert(
            "DeviceRackAssignment",
            "id position face heightU deviceId rackId deletedAt",
            [q(did(f"rackassign:{label}")), position, qe(face, "RackFace"), height_u, device_sql, q(RACK_ID), "NULL"],
            "deviceId",
        )
    )


def _console_port(pid: str, name: str, ptype: str, speed: int, device_sql: str) -> str:
    return emit_upsert(
        "ConsolePort",
        "id name type speed deviceId",
        [q(pid), q(name), qe(ptype, "ConsolePortType"), speed, device_sql],
        "deviceId name",
    )


def _console_server_port(pid: str, name: str, device_sql: str) -> str:
    return emit_upsert(
        "ConsoleServerPort",
        "id name type speed deviceId",
        [q(pid), q(name), qe("RJ45", "ConsolePortType"), 9600, device_sql],
        "deviceId name",
    )


def _power_port(pid: str, name: str, ptype: str, maxdraw: int, alloc: int, device_sql: str) -> str:
    return emit_upsert(
        "PowerPort",
        "id name type maximumDraw allocatedDraw deviceId",
        [q(pid), q(name), qe(ptype, "PowerPortType"), maxdraw, alloc, device_sql],
        "deviceId name",
    )


def _power_outlet(pid: str, name: str, device_sql: str, power_port_id: str) -> str:
    return emit_upsert(
        "PowerOutlet",
        "id name type feedLegPhase deviceId powerPortId",
        [q(pid), q(name), qe("IEC_C13", "PowerOutletType"), qe("A", "FeedLegPhase"), device_sql, q(power_port_id)],
        "deviceId name",
    )


def _interface(pid: str, name: str, itype: str, device_sql: str, mgmt_only: bool = False, speed: int = 25000) -> str:
    return emit_upsert(
        "Interface",
        "id name type enabled mgmtOnly speed deviceId",
        [q(pid), q(name), qe(itype, "InterfaceType"), "true", str(mgmt_only).lower(), speed, device_sql],
        "deviceId name",
        update="type mgmtOnly speed",
        where='"deletedAt" IS NULL',
    )


def _rear_port(pid: str, name: str, device_sql: str, ptype: str = "LC", positions: int = 1) -> str:
    return emit_upsert(
        "RearPort",
        "id name type positions deviceId",
        [q(pid), q(name), qe(ptype, "PortType"), positions, device_sql],
        "deviceId name",
    )


def _front_port(pid: str, name: str, rear_pid: str, device_sql: str, ptype: str = "LC", position: int = 1) -> str:
    return emit_upsert(
        "FrontPort",
        "id name type rearPortId rearPortPosition deviceId",
        [q(pid), q(name), qe(ptype, "PortType"), q(rear_pid), position, device_sql],
        "deviceId name",
        update="type rearPortId rearPortPosition",
    )


def _cable(
    out: list[str], label: str, ctype: str, a_type: str, a_id: str, b_type: str | None, b_id: str | None, clabel: str
) -> str:
    """Emit one Cable + its terminations into `out`; returns the cable id. No B side = a one-ended cable.

    Callers need the id set to build the port-release DELETE (`_release_switch_ports`) that has
    to run before these inserts.
    """
    cid = did(f"cable:{label}")
    out.append(
        emit_upsert(
            "Cable",
            "id type status label",
            [q(cid), qe(ctype, "CableType"), qe("CONNECTED", "CableStatus"), q(clabel)],
            "id",
        )
    )
    ends = [("A", a_type, a_id)] + ([("B", b_type, b_id)] if b_type and b_id else [])
    for side, ttype, tid in ends:
        term = [qe(side, "CableSide"), qe(ttype, "CableTerminationType"), tid, q(cid)]
        out.append(
            emit_upsert(
                "CableTermination",
                "id cableSide terminationType terminationId cableId",
                [q(did(f"cterm:{label}:{side}")), *term],
                "cableId cableSide",
                updated_at=False,
            )
        )
    return cid


def _release_switch_ports(switch_ref: str, cable_ids: list[str]) -> str:
    """Retire every cable landing on sim-tor-1 that this run does not emit.

    CableTermination is unique on BOTH (cableId, cableSide) and (terminationType, terminationId),
    but an upsert can arbitrate only one. A switch port left claimed by a retired cable — what a
    fleet resize used to produce — aborts the insert below instead of being absorbed.

    Deleting the Cable rather than just its switch-side termination matters: a server uplink is
    INTERFACE on *both* ends, so freeing only the switch end would strand the eth0 end and leave a
    one-legged cable. Terminations cascade with the cable, so both ends go together.
    """
    keep = wrap_list([q(cid) for cid in cable_ids], "WHERE c.id NOT IN (", ")", indent="    ")
    return (
        'DELETE FROM "Cable" c\n'
        f"{keep}\n"
        "    AND EXISTS (\n"
        '        SELECT 1 FROM "CableTermination" ct\n'
        '        JOIN "Interface" i ON i.id = ct."terminationId"\n'
        '        WHERE ct."cableId" = c.id\n'
        '            AND ct."terminationType" = \'INTERFACE\'::"CableTerminationType"\n'
        f'            AND i."deviceId" = {switch_ref}\n'
        "    );"
    )


def _tag_id(name: str, org_id: str) -> str:
    # Tag is unique on (organizationId, name), so an org-blind id collides with the old org's row
    return did(f"tag:{org_id}:{name}")


def _tag(name: str, color: str, org_id: str) -> str:
    return emit_tag(_tag_id(name, org_id), name, slugify(name), "#" + color, org_id)


def _tag_assign(tag_name: str, obj_type: str, object_sql: str, org_id: str) -> str:
    return emit_tag_assign(_tag_id(tag_name, org_id), obj_type, object_sql)


def _global_tag_id(name: str) -> str:
    return did(f"tag:global:{name}")


def _adopt_org_tag_as_global(name: str, org_id: str) -> str:
    """Turn the tag an older seed wrote under the sim org into the global one, keeping its assignments.

    Must precede the global upsert: once a global row exists the guard skips and the org row stays as is.
    """
    return (
        f'UPDATE "Tag" SET id = {q(_global_tag_id(name))}, "organizationId" = NULL, "updatedAt" = NOW()\n'
        f"WHERE id = {q(_tag_id(name, org_id))}\n"
        f'    AND NOT EXISTS (SELECT 1 FROM "Tag" WHERE "organizationId" IS NULL AND (name = {q(name)} '
        f"OR slug = {q(slugify(name))}));"
    )


def generate() -> str:
    s = get_settings()
    org_id = s.sim.hydrahost_org_id
    zone_id = zone_uuid(0)

    fleet = require_fleet()
    if not fleet.has_vm:
        return header("55-dcim.py") + "-- no VM nodes: no sim VM DCIM decoration.\n"
    servers = [(i, n.name) for i, n in enumerate(fleet.nodes) if n.seed == "server"]

    out: list[str] = [header("55-dcim.py"), "BEGIN;\n"]

    # ── Manufacturers + DeviceModels ────────────────────────────────────────────
    out.append("-- Manufacturers + device models (catalog for the Device-Models page)")
    for name in MANUFACTURERS:
        out.append(
            emit_upsert(
                "Manufacturer",
                "id name slug",
                [q(did(f"mfr:{name}")), q(name), q(slugify(name))],
                "name",
            )
        )
    out.append("\n-- Manufacturer contacts")
    for mfr, name, title, email, phone, notes, ticketing_portal, website in MANUFACTURER_CONTACTS:
        contact_id = did(f"mfr-contact:{mfr}:{email}")
        out.append(
            f"""INSERT INTO "Contact" (
    id, name, title, email, phone, notes, "ticketingPortalUrl", website,
    "manufacturerId", "createdAt", "updatedAt"
)
VALUES (
    {q(contact_id)}, {q(name)}, {q(title)}, {q(email)}, {q(phone)}, {q(notes)},
    {q(ticketing_portal)}, {q(website)},
    {_manufacturer_ref(mfr)}, NOW(), NOW()
)
ON CONFLICT (id) DO UPDATE SET
    name = EXCLUDED.name, title = EXCLUDED.title, email = EXCLUDED.email,
    phone = EXCLUDED.phone, notes = EXCLUDED.notes,
    "ticketingPortalUrl" = EXCLUDED."ticketingPortalUrl", website = EXCLUDED.website,
    "zoneId" = NULL, "organizationId" = NULL, "manufacturerId" = EXCLUDED."manufacturerId",
    "contactType" = NULL, "isShippingContact" = FALSE, "deletedAt" = NULL, "updatedAt" = NOW();"""
        )
    for mfr, model, ff, height_u, max_w, desc in MODELS:
        h = "NULL" if height_u is None else str(height_u)
        w = "NULL" if max_w is None else str(max_w)
        out.append(
            emit_upsert(
                "DeviceModel",
                "id manufacturerId model slug formFactor heightU maxPowerW isFullDepth description",
                [
                    q(did(f"model:{mfr}|{model}")),
                    _manufacturer_ref(mfr),
                    q(model),
                    q(slugify(f"{mfr}-{model}")),
                    q(ff),
                    h,
                    w,
                    "true",
                    q(desc),
                ],
                "manufacturerId model",
                update="formFactor heightU maxPowerW description",
            )
        )
    # Attach the server model to every cpu-N (they have no model from 50-devices).
    if servers:
        server_ids = ", ".join(q(sim_device_uuid(i)) for i, _ in servers)
        out.append(
            f"""UPDATE "Device" SET "deviceModelId" = {_model_ref(*SERVER_MODEL)}, "updatedAt" = NOW()
WHERE id IN ({server_ids});"""
        )

    # ── Rack roles + the single rack ────────────────────────────────────────────
    out.append("\n-- DCIM rack roles + the one shared sim rack")
    for name, slug, color in RACK_ROLES:
        out.append(
            emit_upsert(
                "DcimRackRole",
                "id name slug color",
                [q(did(f"rackrole:{slug}")), q(name), q(slug), q("#" + color)],
                "slug",
            )
        )
    # Keyed on the deterministic id, so a re-seed revives a soft-deleted SIM-R1 instead of hitting Rack_pkey.
    out.append(
        emit_upsert(
            "Rack",
            "id name status roleId heightU zoneId organizationId description deletedAt",
            [
                q(RACK_ID),
                q(RACK_NAME),
                qe("ACTIVE", "RackStatus"),
                # By slug: an existing catalog row keeps its own id on the upsert above.
                """(SELECT id FROM "DcimRackRole" WHERE slug = 'mixed')""",
                RACK_HEIGHT_U,
                q(zone_id),
                q(org_id),
                q("Simulated lab rack — every sim device mounts here"),
                "NULL",
            ],
            "id",
        )
    )

    # ── Peer infrastructure devices ─────────────────────────────────────────────
    out.append("\n-- Peer infra devices (role=Server + model + empty Server child row)")
    for name, mfr, model in PEERS:
        _peer_device(out, name, mfr, model, zone_id, org_id)

    def peer_ref(name: str) -> str:
        return q(did(f"device:{name}"))

    # Per-role facility devices (own DeviceRole + MTI child row): render on the per-role DCIM pages,
    # supplier-scoped. The PDUs and CDUs hang in the rack as 0U devices (see "Rack elevation" below).
    out.append("\n-- PDU-role devices (Device.role=PDU + Pdu child row) for /dcim/pdus")
    for name, mfr, model, outlets, amps, voltage, power in ROLE_PDUS:
        _role_device(out, name, "PDU", mfr, model, zone_id, org_id)
        child = [outlets, amps, q(voltage), qe(power, "PduPowerStatus")]
        _extension(out, "Pdu", name, "outletCount ratedAmperage voltageType powerStatus", child)

    out.append("\n-- CDU-role devices (Device.role=CDU + Cdu child row) for /dcim/cdus")
    for name, mfr, model, coolant, flow, thermal, airflow, power in ROLE_CDUS:
        _role_device(out, name, "CDU", mfr, model, zone_id, org_id)
        child = [q(coolant), flow, thermal, qe(airflow, "Airflow"), qe(power, "CduPowerStatus")]
        _extension(out, "Cdu", name, "coolantType ratedFlowRateLpm ratedThermalCapacityKw airflow powerStatus", child)

    out.append("\n-- Switch-role devices (Device.role=Switch + Switch child row) for /dcim/switches")
    for name, mfr, model, switch_role, fabric, port_count, power in ROLE_SWITCHES:
        _role_device(out, name, "Switch", mfr, model, zone_id, org_id)
        child = [q(switch_role), q(fabric), port_count, qe(power, "SwitchPowerStatus")]
        _extension(
            out,
            "Switch",
            name,
            "switchRole fabric portCount powerStatus",
            child,
        )

    out.append("\n-- Router-role devices (Device.role=Router + Router child row) for /dcim/routers")
    for name, mfr, model, router_type, bgp_asn, power in ROLE_ROUTERS:
        _role_device(out, name, "Router", mfr, model, zone_id, org_id)
        child = [q(router_type), bgp_asn, qe(power, "RouterPowerStatus")]
        _extension(out, "Router", name, "routerType bgpAsn powerStatus", child)

    out.append("\n-- RackBrush-role devices (Device.role=RackBrush + RackBrush child row) for /dcim/rack-brushes")
    for name, mfr, model, material, height_u in ROLE_RACK_BRUSHES:
        _role_device(out, name, "RackBrush", mfr, model, zone_id, org_id)
        _extension(out, "RackBrush", name, "brushMaterial rackUnitHeight", [q(material), height_u])

    out.append("\n-- PatchPanel-role devices (Device.role=PatchPanel + PatchPanel child row) for /dcim/patch-panels")
    # A DB seeded before sim-patch-1 became a PatchPanel still holds its Server child row.
    out.append(f'DELETE FROM "Server" WHERE "deviceId" = {peer_ref(PATCH)};')
    for name, mfr, model, panel_type, port_count, height_u in ROLE_PATCH_PANELS:
        _role_device(out, name, "PatchPanel", mfr, model, zone_id, org_id)
        child = [q(panel_type), port_count, height_u]
        _extension(out, "PatchPanel", name, "panelType portCount rackUnitHeight", child)

    out.append("\n-- Decommissioned passive devices for the Decommissioned tabs")
    for name in DECOMMISSIONED:
        out.append(
            f'UPDATE "Device" SET "deletedAt" = COALESCE("deletedAt", NOW()), '
            f"status = 'MAINTENANCE'::\"DeviceStatus\" WHERE id = {peer_ref(name)};"
        )

    # Rack elevation: servers stack from the bottom on the FRONT face (2U each, odd Us 1,3,5,…);
    # peers hang off the REAR face at fixed top-of-rack Us, so they never collide on (position, face).
    out.append("\n-- Rack elevation")
    for i, _ in servers:
        _rack_assign(out, q(sim_device_uuid(i)), f"srv:{i}", 1 + i * 2, "FRONT", 2)
    _rack_assign(out, peer_ref(PDU), "pdu", RACK_HEIGHT_U, "REAR", 1)
    _rack_assign(out, peer_ref(SWITCH), "tor", RACK_HEIGHT_U - 1, "REAR", 1)
    _rack_assign(out, peer_ref(CONSERVER), "conserver", RACK_HEIGHT_U - 2, "REAR", 1)
    _rack_assign(out, peer_ref(PATCH), "patch", RACK_HEIGHT_U - 3, "REAR", 1)
    for name, unit in PASSIVE_RACK_UNITS.items():
        _rack_assign(out, peer_ref(name), name, unit, "REAR", 1)
    for name, *_ in ROLE_PDUS + ROLE_CDUS:
        _rack_assign(out, peer_ref(name), name, None, "REAR", 0)

    # ── Ports: servers (console + power), then each peer's ports ────────────────
    out.append("\n-- Server console + power ports")
    for i, _ in servers:
        sid = q(sim_device_uuid(i))
        out.append(_console_port(did(f"cport:srv:{i}"), "Console", "RJ45", 115200, sid))
        out.append(_power_port(did(f"pport:srv:{i}"), "PSU1", "IEC_C14", 800, 400, sid))

    # One swp per fleet node, keyed by node index (not server position) so a node keeps its port
    # when a sibling changes its seed mode. The patch-panel uplinks sit on fixed ports above it.
    node_swp_count = len(fleet.nodes)
    if node_swp_count >= PATCH_FRONT_SWP:
        # Overrunning the uplinks would put a node and a patch cable on one port, which the
        # CableTermination unique index only rejects once the SQL is already half applied.
        raise ValueError(
            f"fleet has {node_swp_count} nodes but {SWITCH} ({PATCH_FRONT_SWP - 1} usable ports + "
            f"swp{PATCH_FRONT_SWP}/swp{PATCH_REAR_SWP} uplinks) cannot host them all"
        )
    out.append(
        f"\n-- Switch interfaces (mgmt0 + swp1..swp{node_swp_count} + swp{PATCH_FRONT_SWP}/swp{PATCH_REAR_SWP}"
        f" + swp{UPLINK_400G_SWP} + swp{CIRCUIT_SWP})"
    )
    out.append(_interface(did("if:tor:mgmt0"), "mgmt0", "ETHERNET_1G", peer_ref(SWITCH), mgmt_only=True, speed=1000))
    for p in [*range(1, node_swp_count + 1), PATCH_FRONT_SWP, PATCH_REAR_SWP, CIRCUIT_SWP, *PATCH_PANEL_SWPS]:
        out.append(_interface(did(f"if:tor:swp{p}"), f"swp{p}", "ETHERNET_25G", peer_ref(SWITCH), speed=25000))
    out.append(
        _interface(
            did(f"if:tor:swp{UPLINK_400G_SWP}"),
            f"swp{UPLINK_400G_SWP}",
            "ETHERNET_400G",
            peer_ref(SWITCH),
            speed=400000,
        )
    )

    out.append("\n-- PDU input port + outlets")
    out.append(_power_port(did("pport:pdu:input"), "INPUT", "IEC_C20", 17000, 0, peer_ref(PDU)))
    for i, _ in servers:
        out.append(_power_outlet(did(f"poutlet:{i}"), f"Outlet-{i + 1}", peer_ref(PDU), did("pport:pdu:input")))

    out.append("\n-- Console-server mgmt + aggregator ports")
    out.append(_interface(did("if:cs:mgmt0"), "mgmt0", "ETHERNET_1G", peer_ref(CONSERVER), mgmt_only=True, speed=1000))
    for i, _ in servers:
        out.append(_console_server_port(did(f"csport:{i}"), f"port-{i + 1:02d}", peer_ref(CONSERVER)))

    out.append("\n-- Patch-panel rear + front ports")
    for n in (1, 2):
        out.append(_rear_port(did(f"rport:{n}"), f"RP-{n:02d}", peer_ref(PATCH)))
        out.append(_front_port(did(f"fport:{n}"), f"FP-{n:02d}", did(f"rport:{n}"), peer_ref(PATCH)))
    for name, rear_type, rear_count, positions, front_type in PATCH_PANEL_PORTS:
        for r in range(1, rear_count + 1):
            out.append(_rear_port(did(f"rport:{name}:{r}"), f"RP-{r:02d}", peer_ref(name), rear_type, positions))
        for f in range(rear_count * positions):
            rear, position = divmod(f, positions)
            out.append(
                _front_port(
                    did(f"fport:{name}:{f + 1}"),
                    f"FP-{f + 1:02d}",
                    did(f"rport:{name}:{rear + 1}"),
                    peer_ref(name),
                    front_type,
                    position + 1,
                )
            )

    # ── Cables: wire it together (exercises every CableTermination type) ────────
    cables: list[str] = []
    cable_ids: list[str] = []

    def wire(label: str, ctype: str, a_type: str, a_id: str, b_type: str | None, b_id: str | None, clabel: str) -> None:
        """Buffer one cable, remembering its id for the port-release DELETE that precedes them."""
        cable_ids.append(_cable(cables, label, ctype, a_type, a_id, b_type, b_id, clabel))

    for i, name in servers:
        wire(
            f"net:{i}",
            "DAC",
            "INTERFACE",
            data_nic_ref(sim_device_uuid(i), fleet.nodes[i].data_mac),
            "INTERFACE",
            q(did(f"if:tor:swp{i + 1}")),
            f"{name} eth0 → {SWITCH} swp{i + 1}",
        )
        wire(
            f"pwr:{i}",
            "POWER",
            "POWER_PORT",
            q(did(f"pport:srv:{i}")),
            "POWER_OUTLET",
            q(did(f"poutlet:{i}")),
            f"{name} PSU1 → {PDU} Outlet-{i + 1}",
        )
        wire(
            f"con:{i}",
            "SERIAL",
            "CONSOLE_PORT",
            q(did(f"cport:srv:{i}")),
            "CONSOLE_SERVER_PORT",
            q(did(f"csport:{i}")),
            f"{name} Console → {CONSERVER} port-{i + 1:02d}",
        )
    wire(
        "patch-front",
        "SMF_OS2",
        "FRONT_PORT",
        q(did("fport:1")),
        "INTERFACE",
        q(did(f"if:tor:swp{PATCH_FRONT_SWP}")),
        f"{PATCH} FP-01 → {SWITCH} swp{PATCH_FRONT_SWP}",
    )
    wire(
        "patch-rear",
        "SMF_OS2",
        "REAR_PORT",
        q(did("rport:2")),
        "INTERFACE",
        q(did(f"if:tor:swp{PATCH_REAR_SWP}")),
        f"{PATCH} RP-02 → {SWITCH} swp{PATCH_REAR_SWP}",
    )
    # Data-quality fixtures for the cables list: two one-ended cables and a 1G BMC on a 400G port.
    wire("patch-dangling-front", "SMF_OS2", "FRONT_PORT", q(did("fport:2")), None, None, f"{PATCH} FP-02 (one-ended)")
    wire("patch-dangling-rear", "SMF_OS2", "REAR_PORT", q(did("rport:1")), None, None, f"{PATCH} RP-01 (one-ended)")
    if servers:
        i, name = servers[0]
        wire(
            "ipmi-mismatch",
            "CAT6",
            "INTERFACE",
            _nic_ref(i, "IPMI"),
            "INTERFACE",
            q(did(f"if:tor:swp{UPLINK_400G_SWP}")),
            f"{name} IPMI → {SWITCH} swp{UPLINK_400G_SWP}",
        )
    swp_a1, swp_a2, swp_c1 = PATCH_PANEL_SWPS
    for label, ctype, a_type, a_id, b_type, b_id, clabel in [
        (
            "pp-trunk",
            "SMF_OS2",
            "REAR_PORT",
            "rport:sim-patchpanel-a:1",
            "REAR_PORT",
            "rport:sim-patchpanel-c:1",
            "sim-patchpanel-a RP-01 → sim-patchpanel-c RP-01 (trunk)",
        ),
        (
            "pp-a-fp1",
            "SMF_OS2",
            "FRONT_PORT",
            "fport:sim-patchpanel-a:1",
            "INTERFACE",
            f"if:tor:swp{swp_a1}",
            f"sim-patchpanel-a FP-01 → {SWITCH} swp{swp_a1}",
        ),
        (
            "pp-a-fp2",
            "SMF_OS2",
            "FRONT_PORT",
            "fport:sim-patchpanel-a:2",
            "INTERFACE",
            f"if:tor:swp{swp_a2}",
            f"sim-patchpanel-a FP-02 → {SWITCH} swp{swp_a2}",
        ),
        (
            "pp-c-fp1",
            "SMF_OS2",
            "FRONT_PORT",
            "fport:sim-patchpanel-c:1",
            "INTERFACE",
            f"if:tor:swp{swp_c1}",
            f"sim-patchpanel-c FP-01 → {SWITCH} swp{swp_c1}",
        ),
        (
            "pp-b-mgmt",
            "CAT6",
            "FRONT_PORT",
            "fport:sim-patchpanel-b:1",
            "INTERFACE",
            "if:tor:mgmt0",
            f"sim-patchpanel-b FP-01 → {SWITCH} mgmt0",
        ),
    ]:
        wire(label, ctype, a_type, q(did(a_id)), b_type, q(did(b_id)), clabel)
    if len(servers) > 1:
        i, name = servers[1]
        wire(
            "pp-b-ipmi",
            "CAT6",
            "FRONT_PORT",
            q(did("fport:sim-patchpanel-b:2")),
            "INTERFACE",
            _nic_ref(i, "IPMI"),
            f"sim-patchpanel-b FP-02 → {name} IPMI",
        )
    wire(
        "circuit-a",
        "SMF_OS2",
        "INTERFACE",
        q(did(f"if:tor:swp{CIRCUIT_SWP}")),
        "CIRCUIT_TERMINATION",
        q(did("cterm:001:A")),
        f"{SWITCH} swp{CIRCUIT_SWP} → circuit SIM-XC-001 side A",
    )
    out.append("\n-- Cables")
    out.append(_release_switch_ports(peer_ref(SWITCH), cable_ids))
    out.extend(cables)

    # ── Tags + assignments ──────────────────────────────────────────────────────
    out.append("\n-- Tags + assignments")
    for name, color in TAGS:
        out.append(_tag(name, color, org_id))
    out.append(_adopt_org_tag_as_global("OOB", org_id))
    for name, color in GLOBAL_TAGS:
        out.append(emit_global_tag(_global_tag_id(name), name, slugify(name), "#" + color))
    for i, _ in servers:
        out.append(_tag_assign("Compute", "DEVICE", q(sim_device_uuid(i)), org_id))
        out.append(_tag_assign("Managed", "DEVICE", q(sim_device_uuid(i)), org_id))
    out.append(_tag_assign("Networking", "DEVICE", peer_ref(SWITCH), org_id))
    out.append(_tag_assign("Power", "DEVICE", peer_ref(PDU), org_id))
    out.append(emit_tag_assign(_global_tag_id("OOB"), "DEVICE", peer_ref(CONSERVER)))
    zone_bridge = q(bridge_device_uuid(bridge_ordinal(0)))
    out.append(_tag_assign("Managed", "DEVICE", zone_bridge, org_id))
    out.append(_tag_assign("Networking", "DEVICE", zone_bridge, org_id))
    for name, *_ in [*ROLE_PATCH_PANELS, *ROLE_RACK_BRUSHES]:
        out.append(_tag_assign("Cabling", "DEVICE", peer_ref(name), org_id))
    out.append(_tag_assign("Managed", "ZONE", q(zone_id), org_id))

    # ── BGP: ASNs, peer group, prefix list + rules, sessions ────────────────────
    out.append("\n-- BGP")
    for asn, desc, key in [
        (65000, "Hydra OS sim (local)", "asn:65000"),
        (64512, "Upstream transit (remote)", "asn:64512"),
    ]:
        out.append(
            emit_upsert(
                "Asn",
                "id asn description organizationId",
                [q(did(key)), asn, q(desc), q(org_id)],
                "asn",
            )
        )
    out.append(
        emit_upsert(
            "BgpPeerGroup",
            "id name description organizationId",
            [q(did("pg:transit")), q("transit-upstream"), q("eBGP to upstream transit"), q(org_id)],
            "id",
            update="name description",
        )
    )
    out.append(
        emit_upsert(
            "PrefixList",
            "id name description family organizationId",
            [q(did("pl:out")), q("advertise-out"), q("Prefixes advertised to transit"), q("ipv4"), q(org_id)],
            "id",
            update="name description",
        )
    )
    rules = [
        (10, "permit", fleet.network.cidr),
        (20, "permit", fleet.network.bmc_cidr),
        (30, "deny", "0.0.0.0/0"),
    ]
    for seq, action, prefix in rules:
        out.append(
            emit_upsert(
                "PrefixListRule",
                "id action prefix sequence prefixListId",
                [q(did(f"plr:{seq}")), q(action), q(prefix), seq, q(did("pl:out"))],
                "id",
                update="action prefix sequence",
            )
        )
    # ToR peers upstream; cpu-1 carries a planned session bound to its real eth0 IP.
    out.append(
        emit_upsert(
            "BgpSession",
            f"{_BGP_SESSION_COLS} organizationId",
            [
                q(did("bgp:tor")),
                q("tor-upstream"),
                qe("ACTIVE", "BgpSessionStatus"),
                peer_ref(SWITCH),
                q(did("asn:65000")),
                q(did("asn:64512")),
                q(did("pg:transit")),
                q(did("pl:out")),
                q(org_id),
            ],
            "id",
            update=f"{_BGP_SESSION_UPDATE} organizationId",
        )
    )
    # localAddressId is re-resolved every run: 50-devices deletes+recreates the eth0 IpAddress (new id),
    # which SetNulls this FK, so the upsert MUST refresh it or the session loses its local address.
    if servers:
        first_i, first_name = servers[0]
        out.append(
            emit_upsert(
                "BgpSession",
                f"{_BGP_SESSION_COLS} localAddressId organizationId",
                [
                    q(did("bgp:cpu0")),
                    q(f"{first_name}-upstream"),
                    qe("PLANNED", "BgpSessionStatus"),
                    q(sim_device_uuid(first_i)),
                    q(did("asn:65000")),
                    q(did("asn:64512")),
                    q(did("pg:transit")),
                    q(did("pl:out")),
                    _data_nic_ip_ref(first_i, fleet.nodes[first_i].data_mac),
                    q(org_id),
                ],
                "id",
                update=f"{_BGP_SESSION_UPDATE} localAddressId organizationId",
            )
        )

    # ── Circuits: provider, type, circuit + termination into the zone ───────────
    out.append("\n-- Circuits")
    out.append(
        emit_upsert(
            "Provider",
            "id name slug description",
            [q(did("prov:sim")), q("Sim Transit Co"), q("sim-transit"), q("Simulated upstream transit provider")],
            "slug",
        )
    )
    out.append(
        emit_upsert(
            "ProviderNetwork",
            "id name description providerId",
            [q(did("provnet:sim")), q("Sim Transit Backbone"), q("Provider backbone network"), q(did("prov:sim"))],
            "providerId name",
        )
    )
    out.append(
        emit_upsert(
            "CircuitType",
            "id name slug description",
            [q(did("ct:transit")), q("Internet Transit"), q("internet-transit"), q("IP transit circuit")],
            "slug",
        )
    )
    out.append(
        emit_upsert(
            "Circuit",
            "id cid status commitRate providerId circuitTypeId organizationId description",
            [
                q(did("circ:001")),
                q("SIM-XC-001"),
                qe("ACTIVE", "CircuitStatus"),
                1000000,
                q(did("prov:sim")),
                q(did("ct:transit")),
                q(org_id),
                q("1G IP transit into the sim zone"),
            ],
            "id",
            update="status commitRate",
        )
    )
    # A zone delete soft deletes the termination; revive it unless a live row holds its side, or the insert hits its id.
    out.append(
        f"""UPDATE "CircuitTermination" t SET "deletedAt" = NULL, "updatedAt" = NOW()
WHERE t.id = {q(did("cterm:001:A"))} AND t."deletedAt" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "CircuitTermination" live
    WHERE live."circuitId" = t."circuitId" AND live."termSide" = t."termSide" AND live."deletedAt" IS NULL
);"""
    )
    out.append(
        emit_upsert(
            "CircuitTermination",
            "id termSide portSpeed upstreamSpeed xconnectId circuitId zoneId",
            [
                q(did("cterm:001:A")),
                qe("A", "CircuitTerminationSide"),
                1000000,
                1000000,
                q("XC-SIM-001-A"),
                q(did("circ:001")),
                q(zone_id),
            ],
            "circuitId termSide",
            where='"deletedAt" IS NULL',
            update="portSpeed upstreamSpeed zoneId",
        )
    )
    out.append(
        f'UPDATE "BgpSession" SET "circuitId" = {q(did("circ:001"))}, "updatedAt" = NOW() '
        f"WHERE id = {q(did('bgp:tor'))};"
    )

    out.append("\nCOMMIT;")
    return "\n".join(out) + "\n"


if __name__ == "__main__":
    logs_to_stderr()
    print(generate(), end="")
