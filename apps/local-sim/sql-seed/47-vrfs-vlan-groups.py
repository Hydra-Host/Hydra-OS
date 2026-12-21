#!/usr/bin/env python
"""Generator: sim ``Vrf`` + per-zone ``VlanGroup`` rows → SQL.

Admin IPAM UI needs at least one VRF and VLAN group to exercise list/create/edit
flows against the hermetic stack. One org-scoped VRF is shared by every zone;
each zone gets its own VLAN group. Existing ``Prefix`` rows from ``46-prefixes``
are attached to the VRF so relation counts are non-zero. Numbering: 47 > 46."""

from __future__ import annotations

from pathlib import Path

import yaml
from local.config import get_settings
from local.seed.overlay import on_conflict, prefix_uuid, removed_seed_keys, seed_key, vlan_group_uuid, vrf_uuid
from local.sqlemit import header, logs_to_stderr, q
from local.zones import zone_uuid

_VRF_NAME = "sim-vrf"
_VRF_RD = "65000:1"
# The role slugs ``46-prefixes`` keys its prefix UUIDs on.
_PREFIX_SLUGS = ("primary", "management")


# an active row that holds the seeded name or rd keeps the seeded row archived; reviving it would abort the seed
_VRF_UPDATE = """    name = EXCLUDED.name,
    rd = EXCLUDED.rd,
    description = EXCLUDED.description,
    "organizationId" = EXCLUDED."organizationId",
    "deletedAt" = CASE WHEN EXISTS (
        SELECT 1 FROM "Vrf" taken
        WHERE taken."organizationId" = EXCLUDED."organizationId"
          AND taken."deletedAt" IS NULL AND taken.id <> cur.id
          AND (lower(taken.name) = lower(EXCLUDED.name) OR taken.rd = EXCLUDED.rd)
    ) THEN cur."deletedAt" ELSE NULL END,
    "updatedAt" = NOW()"""

_VLAN_GROUP_UPDATE = """    name = EXCLUDED.name,
    description = EXCLUDED.description,
    "minVid" = EXCLUDED."minVid",
    "maxVid" = EXCLUDED."maxVid",
    "zoneId" = EXCLUDED."zoneId",
    "deletedAt" = NULL,
    "updatedAt" = NOW()"""


def _vrf_sql(vrf_id: str, org_id: str, *, removed: bool = False) -> str:
    return f"""-- org-scoped VRF for admin IPAM / prefix association
INSERT INTO "Vrf" AS cur (id, name, rd, description, "organizationId", "createdAt", "updatedAt")
VALUES (
    {q(vrf_id)}, {q(_VRF_NAME)}, {q(_VRF_RD)},
    'Sim default VRF (seeded for admin IPAM)',
    {q(org_id)}, NOW(), NOW()
)
{on_conflict(_VRF_UPDATE, removed=removed)}
"""


def _vlan_group_sql(group_id: str, zone_id: str, zone_name: str, *, removed: bool = False) -> str:
    name = f"{zone_name}-vlans"
    return f"""-- VLAN group for zone {zone_id} ({zone_name})
INSERT INTO "VlanGroup" (id, name, description, "minVid", "maxVid", "zoneId", "createdAt", "updatedAt")
VALUES (
    {q(group_id)}, {q(name)},
    {q(f"Sim VLAN group for {zone_name}")},
    2, 4094, {q(zone_id)}, NOW(), NOW()
)
{on_conflict(_VLAN_GROUP_UPDATE, removed=removed)}
"""


def _attach_prefixes_sql(vrf_id: str, org_id: str, prefix_ids: list[str]) -> str:
    """Move the prefixes ``46-prefixes`` owns into the sim VRF, and only those.

    A sweep over every null-VRF prefix in the org also caught the rows the hub's bridge-presence
    reconciler derives from a spoke's live NICs. Every zone shares one subnet here, so a second zone
    reports a CIDR zone 0 already holds, and the sweep drove both rows onto one
    ``Prefix_active_unique`` slot. The NOT EXISTS guard covers the same clash left by an older run.
    """
    ids = ", ".join(q(pid) for pid in prefix_ids)
    return f"""-- attach the seeded prefixes to the sim VRF (counts show up in admin VRF list)
UPDATE "Prefix" p
SET "vrfId" = {q(vrf_id)}, "updatedAt" = NOW()
WHERE p.id IN ({ids})
  AND p."organizationId" = {q(org_id)}
  AND p."deletedAt" IS NULL
  AND p."vrfId" IS DISTINCT FROM {q(vrf_id)}
  AND NOT EXISTS (
    SELECT 1 FROM "Prefix" o
    WHERE o."organizationId" = p."organizationId"
      AND o."deletedAt" IS NULL
      AND o."vrfId" = {q(vrf_id)}
      AND o.prefix = p.prefix
      AND o.id <> p.id
  );
"""


def _attach_gateways_sql(org_id: str) -> str:
    """Carry each gateway into its prefix's VRF.

    Load-bearing, not cosmetic: the hub's netplan planner resolves a device's route VRF as
    ``ip.vrfId ?? prefix.vrfId`` and then matches ``gateway.vrfId`` against it. Sim device IPs carry
    no VRF, so once the sweep above puts a prefix in the sim VRF, a NULL-VRF gateway on that prefix
    can never match and the device renders with no default route. Runs after the prefix sweep.
    """
    return f"""-- gateways follow their prefix into the VRF (netplan matches gateway.vrfId against it)
UPDATE "Gateway" g
SET "vrfId" = p."vrfId", "updatedAt" = NOW()
FROM "Prefix" p
WHERE p.id = g."prefixId"
  AND p."organizationId" = {q(org_id)}
  AND p."deletedAt" IS NULL
  AND g."vrfId" IS DISTINCT FROM p."vrfId";
"""


def generate() -> str:
    s = get_settings()
    org_id = s.sim.hydrahost_org_id
    fleet = yaml.safe_load(Path(s.paths.fleet_path).read_text())
    zones_meta = fleet.get("zones") or [{"index": 0, "name": s.sim.zone_name}]

    ordered = sorted(zones_meta, key=lambda zz: zz["index"])
    vrf_id = vrf_uuid(org_id)
    removed = removed_seed_keys()
    out: list[str] = [header("47-vrfs-vlan-groups.py"), "BEGIN;\n\n"]
    out.append(_vrf_sql(vrf_id, org_id, removed=seed_key("vrf", None, "default") in removed))
    out.append("\n")
    for z in ordered:
        zid = zone_uuid(z["index"])
        out.append(
            _vlan_group_sql(
                vlan_group_uuid(zid), zid, z["name"], removed=seed_key("vlan-group", z["index"], "default") in removed
            )
        )
    out.append("\n")
    # Every zone's candidate ids, not just the IPAM owner's: an id with no row matches nothing, and
    # the list stays right wherever ``46-prefixes`` emits a pair per zone.
    prefix_ids = [prefix_uuid(zone_uuid(z["index"]), slug) for z in ordered for slug in _PREFIX_SLUGS]
    out.append(_attach_prefixes_sql(vrf_id, org_id, prefix_ids))
    out.append(_attach_gateways_sql(org_id))
    out.append("COMMIT;\n")
    return "".join(out)


if __name__ == "__main__":
    logs_to_stderr()
    print(generate(), end="")
