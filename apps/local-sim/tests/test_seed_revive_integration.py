from __future__ import annotations

import importlib.util
import json
import os
import shutil
import uuid
from pathlib import Path

import local.config as cfg
import psycopg
import pytest
from local.derived import LOCAL_NS
from local.process_utils import run
from local.seed.overlay import ACTIVE_OVERLAY, vlan_group_uuid
from local.zones import zone_uuid
from psycopg import conninfo, sql

_DSN = os.environ.get("HUB_DATABASE_URL")

pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(
        not _DSN or shutil.which("pg_dump") is None or shutil.which("psql") is None,
        reason="needs HUB_DATABASE_URL and the pg_dump and psql clients",
    ),
]

_SQL_SEED = Path(__file__).resolve().parents[1] / "sql-seed"
_GENERATORS = ("45-zone.py", "46-prefixes.py", "47-vrfs-vlan-groups.py", "48-vlans-ip-ranges.py")
_ORG_ID = "00000000-0000-0000-0000-000000000000"
_ZONE_ID = zone_uuid(0)
_SEEDED_DATA_VLAN = str(uuid.uuid5(LOCAL_NS, f"vlan:{_ZONE_ID}:data"))
_SEEDED_RESERVED_VLAN = str(uuid.uuid5(LOCAL_NS, f"vlan:{_ZONE_ID}:reserved"))
_SEEDED_VLAN_GROUP = vlan_group_uuid(_ZONE_ID)
_SEEDED_VRF = str(uuid.uuid5(LOCAL_NS, f"vrf:{_ORG_ID}:default"))
_FLEET = (
    "network: {name: t, cidr: 192.168.200.0/24, domain: t.local, bmc_cidr: 192.168.105.0/24}\n"
    "defaults: {cpus: 2, memory_mb: 2048, disk_gb: 40, bmc: {username: a, password: a}}\n"
    "nodes:\n"
    '  - {name: cpu-1, ipmi_mac: "52:54:00:bc:00:01", data_mac: "52:54:00:da:00:01", network_type: nat}\n'
)


def _load(filename: str):
    mod_name = filename.replace("-", "_").removesuffix(".py")
    spec = importlib.util.spec_from_file_location(mod_name, _SQL_SEED / filename)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def scratch_db():
    name = f"sim_seed_revive_{uuid.uuid4().hex}"
    with psycopg.connect(_DSN, autocommit=True) as admin:
        admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
    try:
        dsn = conninfo.make_conninfo(_DSN, dbname=name)
        schema = run("pg_dump", "--schema-only", "--no-owner", "--no-privileges", _DSN, capture=True)
        run("psql", dsn, "-q", "-v", "ON_ERROR_STOP=1", input=schema.stdout, capture=True)
        with psycopg.connect(dsn, autocommit=True) as conn:
            conn.execute(
                'INSERT INTO "Organization" (id, name, "tenantType") VALUES (%s, %s, %s)',
                (_ORG_ID, "Hydra OS Org", "SupplyCustomer"),
            )
        yield dsn
    finally:
        with psycopg.connect(_DSN, autocommit=True) as admin:
            admin.execute(sql.SQL("DROP DATABASE IF EXISTS {} WITH (FORCE)").format(sql.Identifier(name)))


def _generate(tmp_path: Path, monkeypatch) -> list[Path]:
    fleet = tmp_path / "fleet.yml"
    fleet.write_text(_FLEET)
    monkeypatch.setenv("LOCAL_FLEET_PATH", str(fleet))
    monkeypatch.setenv("LOCAL_STATE", str(tmp_path / "local-state"))
    monkeypatch.setenv("SIM_HOST_ARCH", "amd64")
    monkeypatch.setenv("SIM_HYDRAHOST_ORG_ID", _ORG_ID)
    cfg.get_settings.cache_clear()
    files = []
    for gen in _GENERATORS:
        path = tmp_path / gen.replace(".py", ".sql")
        path.write_text(_load(gen).generate())
        files.append(path)
    return files


@pytest.fixture
def seed_files(tmp_path, monkeypatch) -> list[Path]:
    return _generate(tmp_path, monkeypatch)


def _apply(dsn: str, files: list[Path]) -> dict[str, str]:
    failures = {}
    for path in files:
        res = run("psql", dsn, "-q", "-v", "ON_ERROR_STOP=1", "-f", path, check=False, capture=True)
        if res.returncode != 0:
            failures[path.name] = res.stderr
    return failures


def _one(conn: psycopg.Connection, query: str, params: tuple) -> tuple | None:
    return conn.execute(query, params).fetchone()


def test_a_reseed_keeps_an_archived_seeded_vlan_archived_while_an_author_vlan_holds_its_vid(scratch_db, seed_files):
    assert _apply(scratch_db, seed_files) == {}
    with psycopg.connect(scratch_db, autocommit=True) as conn:
        conn.execute('UPDATE "Vlan" SET "deletedAt" = NOW() WHERE id = %s', (_SEEDED_DATA_VLAN,))
        conn.execute(
            'INSERT INTO "Vlan" (id, name, vid, status, "organizationId", "zoneId", "updatedAt") '
            "VALUES (gen_random_uuid(), 'author-data', 100, 'ACTIVE', %s, %s, NOW())",
            (_ORG_ID, _ZONE_ID),
        )

    assert _apply(scratch_db, seed_files) == {}

    with psycopg.connect(scratch_db) as conn:
        assert _one(conn, 'SELECT "deletedAt" IS NOT NULL FROM "Vlan" WHERE id = %s', (_SEEDED_DATA_VLAN,)) == (True,)
        live = conn.execute(
            'SELECT name FROM "Vlan" WHERE "zoneId" = %s AND vid = 100 AND "deletedAt" IS NULL', (_ZONE_ID,)
        ).fetchall()
        assert live == [("author-data",)]


def test_a_reseed_keeps_an_archived_seeded_vrf_archived_while_an_author_vrf_holds_its_name(scratch_db, seed_files):
    assert _apply(scratch_db, seed_files) == {}
    with psycopg.connect(scratch_db, autocommit=True) as conn:
        conn.execute('UPDATE "Vrf" SET "deletedAt" = NOW() WHERE id = %s', (_SEEDED_VRF,))
        conn.execute(
            'INSERT INTO "Vrf" (id, name, "organizationId", "updatedAt") VALUES (gen_random_uuid(), %s, %s, NOW())',
            ("SIM-VRF", _ORG_ID),
        )

    assert _apply(scratch_db, seed_files) == {}

    with psycopg.connect(scratch_db) as conn:
        assert _one(conn, 'SELECT "deletedAt" IS NOT NULL FROM "Vrf" WHERE id = %s', (_SEEDED_VRF,)) == (True,)


def test_a_reseed_keeps_an_archived_seeded_vrf_archived_while_an_author_vrf_holds_its_rd(scratch_db, seed_files):
    assert _apply(scratch_db, seed_files) == {}
    with psycopg.connect(scratch_db, autocommit=True) as conn:
        conn.execute('UPDATE "Vrf" SET "deletedAt" = NOW() WHERE id = %s', (_SEEDED_VRF,))
        conn.execute(
            'INSERT INTO "Vrf" (id, name, rd, "organizationId", "updatedAt") '
            "VALUES (gen_random_uuid(), %s, %s, %s, NOW())",
            ("author-vrf", "65000:1", _ORG_ID),
        )

    assert _apply(scratch_db, seed_files) == {}

    with psycopg.connect(scratch_db) as conn:
        assert _one(conn, 'SELECT "deletedAt" IS NOT NULL FROM "Vrf" WHERE id = %s', (_SEEDED_VRF,)) == (True,)
        live = conn.execute(
            'SELECT name FROM "Vrf" WHERE "organizationId" = %s AND rd = %s AND "deletedAt" IS NULL',
            (_ORG_ID, "65000:1"),
        ).fetchall()
        assert live == [("author-vrf",)]


def test_a_reseed_still_revives_an_archived_seeded_vrf_whose_name_and_rd_are_free(scratch_db, seed_files):
    assert _apply(scratch_db, seed_files) == {}
    with psycopg.connect(scratch_db, autocommit=True) as conn:
        conn.execute('UPDATE "Vrf" SET "deletedAt" = NOW() WHERE id = %s', (_SEEDED_VRF,))

    assert _apply(scratch_db, seed_files) == {}

    with psycopg.connect(scratch_db) as conn:
        assert _one(conn, 'SELECT "deletedAt" IS NULL FROM "Vrf" WHERE id = %s', (_SEEDED_VRF,)) == (True,)


def test_a_reseed_still_revives_an_archived_seeded_vlan_whose_vid_is_free(scratch_db, seed_files):
    assert _apply(scratch_db, seed_files) == {}
    with psycopg.connect(scratch_db, autocommit=True) as conn:
        conn.execute('UPDATE "Vlan" SET "deletedAt" = NOW() WHERE id = %s', (_SEEDED_RESERVED_VLAN,))

    assert _apply(scratch_db, seed_files) == {}

    with psycopg.connect(scratch_db) as conn:
        assert _one(conn, 'SELECT "deletedAt" IS NULL FROM "Vlan" WHERE id = %s', (_SEEDED_RESERVED_VLAN,)) == (True,)


def test_a_reseed_revives_a_soft_deleted_seeded_vlan_group(scratch_db, seed_files):
    assert _apply(scratch_db, seed_files) == {}
    with psycopg.connect(scratch_db, autocommit=True) as conn:
        conn.execute('UPDATE "VlanGroup" SET "deletedAt" = NOW() WHERE id = %s', (_SEEDED_VLAN_GROUP,))

    assert _apply(scratch_db, seed_files) == {}

    with psycopg.connect(scratch_db) as conn:
        assert _one(conn, 'SELECT "deletedAt" IS NULL FROM "VlanGroup" WHERE id = %s', (_SEEDED_VLAN_GROUP,)) == (True,)


def test_a_reseed_never_revives_a_vlan_the_active_overlay_removes(scratch_db, tmp_path, monkeypatch):
    overlay = tmp_path / "local-state" / ACTIVE_OVERLAY
    overlay.parent.mkdir(parents=True)
    bundle = {"apiVersion": "hydraos.scenario/v1", "kind": "CompiledOverlay", "remove": ["vlan/reserved@zone-0"]}
    layers = [{"name": "preset", "overlay": None}, {"name": "bundle", "overlay": bundle}]
    overlay.write_text(json.dumps({"apiVersion": "hydraos.scenario/v1", "kind": "ActiveOverlay", "layers": layers}))
    files = _generate(tmp_path, monkeypatch)
    assert _apply(scratch_db, files) == {}
    with psycopg.connect(scratch_db, autocommit=True) as conn:
        conn.execute(
            'UPDATE "Vlan" SET "deletedAt" = NOW(), name = %s WHERE id = %s', ("archived", _SEEDED_RESERVED_VLAN)
        )

    assert _apply(scratch_db, files) == {}

    with psycopg.connect(scratch_db) as conn:
        assert _one(
            conn, 'SELECT name, "deletedAt" IS NOT NULL FROM "Vlan" WHERE id = %s', (_SEEDED_RESERVED_VLAN,)
        ) == ("archived", True)
