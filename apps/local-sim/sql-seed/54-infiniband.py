#!/usr/bin/env python
"""Generator: converge the sim's InfiniBand state on the ``ufmSim.enable`` knob → SQL.

``50-devices`` upserts each VM's IB port under the name the knob picks (``mlx5_0`` on, ``ib0`` off); this
retires the port under the other name and types or untypes the zones, so turning the knob either way
and reseeding leaves exactly one live IB port per VM and only the ufm zone typed. Runs after ``50``,
which must have upserted the port first."""

from __future__ import annotations

from local.config import get_settings
from local.derived import sim_device_uuid
from local.schema import require_fleet
from local.seed.infiniband import emit_retire_other_ib_port, emit_ufm_zone_typing, emit_ufm_zone_untyping
from local.sqlemit import header, logs_to_stderr
from local.zones import zone_uuid


def generate() -> str:
    ufm = get_settings().ufm_sim
    fleet = require_fleet()
    out: list[str] = [header("54-infiniband.py"), "BEGIN;\n\n"]

    servers = [sim_device_uuid(i) for i, n in enumerate(fleet.nodes) if n.seed == "server"] if fleet.has_vm else []
    if servers:
        out.append(emit_retire_other_ib_port(servers, ufm=ufm.enabled))

    zones = [zone_uuid(z.index) for z in sorted(fleet.zones, key=lambda zz: zz.index)]
    typed = (ufm.zone_id or zone_uuid(0)) if ufm.enabled else None
    if typed in zones:
        out.append(emit_ufm_zone_typing(typed))
    untyped = [z for z in zones if z != typed]
    if untyped:
        out.append(emit_ufm_zone_untyping(untyped))

    out.append("COMMIT;\n")
    return "".join(out)


if __name__ == "__main__":
    logs_to_stderr()
    print(generate(), end="")
