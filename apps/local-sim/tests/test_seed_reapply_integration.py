from __future__ import annotations

import importlib.util
import os
import shutil
import subprocess
import uuid
from pathlib import Path

import local.config as cfg
import psycopg
import pytest
from local.derived import sim_device_uuid
from local.process_utils import run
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
_GENERATORS = ("45-zone.py", "50-devices.py", "51-commissioning-devices.py", "54-infiniband.py", "55-dcim.py")
_ORG_ID = "00000000-0000-0000-0000-000000000000"
_SERVER = sim_device_uuid(0)
_COMMISSION = sim_device_uuid(1)
_SERVER_MAC = "52:54:00:da:00:01"
_COMMISSION_MAC = "52:54:00:da:00:02"
_FLEET = (
    "network: {name: t, cidr: 192.168.200.0/24, domain: t.local, bmc_cidr: 192.168.105.0/24}\n"
    "defaults: {cpus: 2, memory_mb: 2048, disk_gb: 40, bmc: {username: a, password: a}}\n"
    "nodes:\n"
    f'  - {{name: cpu-1, ipmi_mac: "52:54:00:bc:00:01", data_mac: "{_SERVER_MAC}", network_type: nat}}\n'
    f'  - {{name: commission-1, ipmi_mac: "52:54:00:bc:00:02", data_mac: "{_COMMISSION_MAC}",\n'
    "     seed_as_server: false}\n"
)


def _load(filename: str):
    mod_name = filename.replace("-", "_").removesuffix(".py")
    spec = importlib.util.spec_from_file_location(mod_name, _SQL_SEED / filename)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def scratch_db():
    name = f"sim_seed_it_{uuid.uuid4().hex}"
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


@pytest.fixture
def seed_files(tmp_path, monkeypatch) -> list[Path]:
    fleet = tmp_path / "fleet.yml"
    fleet.write_text(_FLEET)
    monkeypatch.setenv("LOCAL_FLEET_PATH", str(fleet))
    monkeypatch.setenv("SIM_HOST_ARCH", "amd64")
    return _generate(tmp_path)


def _generate(tmp_path: Path) -> list[Path]:
    cfg.get_settings.cache_clear()
    files = []
    for gen in _GENERATORS:
        path = tmp_path / gen.replace(".py", ".sql")
        path.write_text(_load(gen).generate())
        files.append(path)
    return files


def _apply(dsn: str, files: list[Path]) -> dict[str, str]:
    failures = {}
    for path in files:
        res = run("psql", dsn, "-q", "-v", "ON_ERROR_STOP=1", "-f", path, check=False, capture=True)
        if res.returncode != 0:
            failures[path.name] = res.stderr
    return failures


def _one(conn: psycopg.Connection, query: str, params: tuple) -> tuple | None:
    return conn.execute(query, params).fetchone()


def test_a_reseed_after_a_data_nic_rename_keeps_the_renamed_row_and_everything_wired_to_it(scratch_db, seed_files):
    assert _apply(scratch_db, seed_files) == {}
    with psycopg.connect(scratch_db, autocommit=True) as conn:
        renamed = conn.execute(
            "UPDATE \"Interface\" SET name = 'enp0s2' "
            'WHERE "deviceId" = ANY(%s) AND name = \'eth0\' AND "deletedAt" IS NULL',
            ([_SERVER, _COMMISSION],),
        ).rowcount
    assert renamed == 2

    assert _apply(scratch_db, seed_files) == {}

    with psycopg.connect(scratch_db) as conn:
        for device, mac in ((_SERVER, _SERVER_MAC), (_COMMISSION, _COMMISSION_MAC)):
            live = conn.execute(
                'SELECT name FROM "Interface" '
                'WHERE "deviceId" = %s AND lower("macAddress") = %s AND "deletedAt" IS NULL',
                (device, mac),
            ).fetchall()
            assert live == [("enp0s2",)]
        eth0 = _one(
            conn,
            'SELECT count(*) FROM "Interface" WHERE "deviceId" = ANY(%s) AND name = \'eth0\' AND "deletedAt" IS NULL',
            ([_SERVER, _COMMISSION],),
        )
        assert eth0 == (0,)

        (nic,) = _one(
            conn,
            'SELECT id FROM "Interface" WHERE "deviceId" = %s AND name = \'enp0s2\' AND "deletedAt" IS NULL',
            (_SERVER,),
        )
        addresses = conn.execute(
            'SELECT id, "interfaceId" FROM "IpAddress" WHERE address = %s::inet AND "deletedAt" IS NULL',
            ("192.168.200.10/24",),
        ).fetchall()
        assert [interface for _, interface in addresses] == [nic]
        address = addresses[0][0]

        uplinks = _one(
            conn,
            'SELECT count(*) FROM "CableTermination" WHERE "terminationType" = \'INTERFACE\' AND "terminationId" = %s',
            (nic,),
        )
        assert uplinks == (1,)
        bgp = _one(conn, 'SELECT "localAddressId" FROM "BgpSession" WHERE name = %s', ("cpu-1-upstream",))
        assert bgp == (address,)
        nat = conn.execute(
            'SELECT "natInsideId" FROM "IpAddress" WHERE address = %s::inet', ("198.51.100.10/32",)
        ).fetchall()
        assert nat == [(address,)]


def _seeded_circuit_side() -> tuple[str, str]:
    dcim = _load("55-dcim.py")
    return dcim.did("cterm:001:A"), dcim.did("circ:001")


def test_a_reseed_revives_a_soft_deleted_seeded_circuit_termination(scratch_db, seed_files):
    termination, _ = _seeded_circuit_side()
    assert _apply(scratch_db, seed_files) == {}
    with psycopg.connect(scratch_db, autocommit=True) as conn:
        conn.execute('UPDATE "CircuitTermination" SET "deletedAt" = NOW() WHERE id = %s', (termination,))

    assert _apply(scratch_db, seed_files) == {}

    with psycopg.connect(scratch_db) as conn:
        assert _one(conn, 'SELECT "deletedAt" IS NULL FROM "CircuitTermination" WHERE id = %s', (termination,)) == (
            True,
        )


def test_a_reseed_keeps_a_soft_deleted_seeded_circuit_termination_while_a_live_row_holds_its_side(
    scratch_db, seed_files
):
    termination, circuit = _seeded_circuit_side()
    assert _apply(scratch_db, seed_files) == {}
    with psycopg.connect(scratch_db, autocommit=True) as conn:
        conn.execute('UPDATE "CircuitTermination" SET "deletedAt" = NOW() WHERE id = %s', (termination,))
        (author,) = conn.execute(
            'INSERT INTO "CircuitTermination" (id, "termSide", "circuitId", "updatedAt") '
            "VALUES (gen_random_uuid(), 'A', %s, NOW()) RETURNING id",
            (circuit,),
        ).fetchone()

    assert _apply(scratch_db, seed_files) == {}

    with psycopg.connect(scratch_db) as conn:
        assert _one(conn, 'SELECT "deletedAt" IS NOT NULL FROM "CircuitTermination" WHERE id = %s', (termination,)) == (
            True,
        )
        live = conn.execute(
            'SELECT id FROM "CircuitTermination" WHERE "circuitId" = %s AND "termSide" = \'A\' AND "deletedAt" IS NULL',
            (circuit,),
        ).fetchall()
        assert live == [(author,)]


def test_concurrent_notify_and_zone_applies_complete_without_a_deadlock(scratch_db, seed_files):
    sim_root = _SQL_SEED.parent
    zone = next(path for path in seed_files if path.name == "45-zone.sql")
    script = '. scripts/tasks/seed-apply.sh; seed_apply "$0" "$1"'
    for _ in range(5):
        procs = [
            subprocess.Popen(
                ["bash", "-c", script, scratch_db, str(target)],
                cwd=sim_root,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            for target in (_SQL_SEED / "20-lifecycle-change-notify.sql", zone)
        ]
        for proc in procs:
            _, stderr = proc.communicate(timeout=120)
            assert proc.returncode == 0, stderr
            assert "deadlock detected" not in stderr


def _ib_state(dsn: str) -> tuple[list[tuple[str, str]], tuple | None]:
    with psycopg.connect(dsn) as conn:
        ports = conn.execute(
            'SELECT name, guid FROM "Interface" WHERE "deviceId" = %s AND "linkType" = \'INFINIBAND\' '
            'AND "deletedAt" IS NULL ORDER BY name',
            (_SERVER,),
        ).fetchall()
        zone = _one(
            conn,
            'SELECT "eastWestNetworkType"::text, "infinibandPartitionManager"::text FROM "Zone" WHERE id = %s',
            (zone_uuid(0),),
        )
    return ports, zone


def test_the_ufm_sim_knob_converges_both_ways_on_a_reseed(scratch_db, tmp_path, monkeypatch):
    off = [("ib0", "0x525400bc00010000")], (None, None)
    on = [("mlx5_0", "5254:00bc:0001:0000")], ("INFINIBAND", "BROKKR")
    fleet = tmp_path / "fleet.yml"
    fleet.write_text(_FLEET)
    monkeypatch.setenv("LOCAL_FLEET_PATH", str(fleet))
    monkeypatch.setenv("SIM_HOST_ARCH", "amd64")

    for enabled, expected in ((False, off), (True, on), (False, off), (True, on)):
        monkeypatch.setenv("UFM_SIM_ENABLED", str(enabled).lower())
        assert _apply(scratch_db, _generate(tmp_path)) == {}
        assert _ib_state(scratch_db) == expected

    with psycopg.connect(scratch_db) as conn:
        retired = conn.execute(
            'SELECT name, count(*) FROM "Interface" WHERE "deviceId" = %s AND "linkType" = \'INFINIBAND\' '
            'AND "deletedAt" IS NOT NULL GROUP BY name ORDER BY name',
            (_SERVER,),
        ).fetchall()
    assert retired == [("ib0", 2), ("mlx5_0", 1)]
