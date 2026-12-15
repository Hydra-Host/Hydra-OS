from __future__ import annotations

from types import SimpleNamespace

import pytest
from local import reset_device as rd
from local.derived import bm_device_uuid, sim_device_uuid
from local.schema import Fleet

_PXE_MAC = "00:00:5e:00:53:b4"
_EXPECTED_UUID = "0e8c9981-6781-5e20-9d8e-a84ccf7f548a"


def _bm_fleet() -> Fleet:
    return Fleet.model_validate(
        {
            "network": {
                "name": "brokkr",
                "cidr": "192.168.200.0/24",
                "domain": "brokkr.local",
                "bmc_cidr": "192.168.105.0/24",
            },
            "nodes": [],
            "baremetal": {
                "iface": "eno1",
                "iface_ip": "198.51.100.1",
                "arch": "amd64",
                "nodes": [
                    {
                        "name": "bench-1",
                        "pxe_mac": _PXE_MAC,
                        "bmc_ip": "198.51.100.250",
                        "bmc_mac": "aa:bb:cc:dd:ee:ff",
                    }
                ],
            },
        }
    )


def _vm_fleet() -> Fleet:
    return Fleet.model_validate(
        {
            "network": {
                "name": "brokkr",
                "cidr": "192.168.200.0/24",
                "domain": "brokkr.local",
                "bmc_cidr": "192.168.105.0/24",
            },
            "nodes": [
                {"name": "gpu-1", "ipmi_mac": "52:54:00:00:00:01", "data_mac": "52:54:00:00:01:01"},
                {"name": "gpu-2", "ipmi_mac": "52:54:00:00:00:02", "data_mac": "52:54:00:00:01:02"},
            ],
        }
    )


def test_bm_resolve_node_by_name():
    fleet = _bm_fleet()
    node = rd._resolve_bm_node(fleet, "bench-1")
    assert node.pxe_mac == _PXE_MAC
    assert bm_device_uuid(node.pxe_mac) == _EXPECTED_UUID
    assert bm_device_uuid(node.pxe_mac) != sim_device_uuid(0)


def test_bm_resolve_unknown_lists_bm_names():
    fleet = _bm_fleet()
    with pytest.raises(SystemExit) as exc:
        rd._resolve_bm_node(fleet, "nope")
    assert "bench-1" in str(exc.value)


def test_bm_cycle_targets_maps_by_uuid():
    fleet = _bm_fleet()
    affected = [(_EXPECTED_UUID, "bench-1", "zone-1")]
    targets = rd._bm_cycle_targets(fleet, affected)
    assert [n.name for n in targets] == ["bench-1"]


def test_bm_cycle_targets_ignores_unmapped():
    fleet = _bm_fleet()
    affected = [("00000000-0000-0000-0000-000000000001", "gpu-1", "zone-1")]
    assert rd._bm_cycle_targets(fleet, affected) == []


def test_bm_cycle_targets_dedupes():
    fleet = _bm_fleet()
    affected = [(_EXPECTED_UUID, "bench-1", "z"), (_EXPECTED_UUID, "bench-1", "z")]
    assert [n.name for n in rd._bm_cycle_targets(fleet, affected)] == ["bench-1"]


def test_main_dispatches_to_bm_branch(monkeypatch):
    called: dict[str, object] = {}
    monkeypatch.setattr(rd, "load_fleet", lambda: _bm_fleet())
    monkeypatch.setattr(rd, "_main_baremetal", lambda fleet, arg: called.setdefault("bm", arg))
    monkeypatch.setattr(rd, "_main_vm", lambda fleet, arg: called.setdefault("vm", arg))
    rd.main(["bench-1"])
    assert called == {"bm": "bench-1"}


def test_main_dispatches_to_vm_branch(monkeypatch):
    called: dict[str, object] = {}
    monkeypatch.setattr(rd, "load_fleet", lambda: _vm_fleet())
    monkeypatch.setattr(rd, "_main_baremetal", lambda fleet, arg: called.setdefault("bm", arg))
    monkeypatch.setattr(rd, "_main_vm", lambda fleet, arg: called.setdefault("vm", arg))
    rd.main(["gpu-1"])
    assert called == {"vm": "gpu-1"}


def _two_plane_fleet() -> Fleet:
    return Fleet.model_validate(
        {
            "network": {
                "name": "brokkr",
                "cidr": "192.168.200.0/24",
                "domain": "brokkr.local",
                "bmc_cidr": "192.168.105.0/24",
            },
            "nodes": [
                {"name": "gpu-1", "ipmi_mac": "52:54:00:00:00:01", "data_mac": "52:54:00:00:01:01"},
            ],
            "baremetal": {
                "iface": "eno1",
                "iface_ip": "198.51.100.1",
                "arch": "amd64",
                "nodes": [
                    {
                        "name": "bench-1",
                        "pxe_mac": _PXE_MAC,
                        "bmc_ip": "198.51.100.250",
                        "bmc_mac": "aa:bb:cc:dd:ee:ff",
                    }
                ],
            },
        }
    )


def test_main_routes_a_bare_metal_name_in_a_two_plane_fleet(monkeypatch):
    called: dict[str, object] = {}
    monkeypatch.setattr(rd, "load_fleet", lambda: _two_plane_fleet())
    monkeypatch.setattr(rd, "_main_baremetal", lambda fleet, arg: called.setdefault("bm", arg))
    monkeypatch.setattr(rd, "_main_vm", lambda fleet, arg: called.setdefault("vm", arg))
    rd.main(["bench-1"])
    assert called == {"bm": "bench-1"}


def test_main_routes_a_vm_name_in_a_two_plane_fleet(monkeypatch):
    called: dict[str, object] = {}
    monkeypatch.setattr(rd, "load_fleet", lambda: _two_plane_fleet())
    monkeypatch.setattr(rd, "_main_baremetal", lambda fleet, arg: called.setdefault("bm", arg))
    monkeypatch.setattr(rd, "_main_vm", lambda fleet, arg: called.setdefault("vm", arg))
    rd.main(["gpu-1"])
    assert called == {"vm": "gpu-1"}


def test_main_requires_fleet(monkeypatch):
    monkeypatch.setattr(rd, "load_fleet", lambda: None)
    with pytest.raises(SystemExit, match=r"no fleet\.yml"):
        rd.main(["bench-1"])


class _RecordingCursor:
    def __init__(self, server_row=("srv-1",)):
        self.sqls: list[str] = []
        self._server_row = server_row
        self.rowcount = 0

    def execute(self, sql, params=None):
        self.sqls.append(sql)

    def fetchone(self):
        return self._server_row


def _has_data_nic_cleanup(sqls: list[str]) -> bool:
    return any('"mgmtOnly" = false' in s and "IpAddress" in s and '"deletedAt" = NOW()' in s for s in sqls)


def test_reset_postgres_bm_clears_data_nic_ips():
    cur = _RecordingCursor()
    counts = rd._reset_postgres(cur, _EXPECTED_UUID, [_EXPECTED_UUID], bm=True)
    assert _has_data_nic_cleanup(cur.sqls)
    assert not any("ii.name = 'eth0'" in s for s in cur.sqls)
    assert "data_nic_ips_cleared" in counts


def test_reset_postgres_vm_does_not_clear_data_nic_ips():
    cur = _RecordingCursor()
    counts = rd._reset_postgres(cur, sim_device_uuid(0), [sim_device_uuid(0)])
    assert not _has_data_nic_cleanup(cur.sqls)
    assert "data_nic_ips_cleared" not in counts


def test_reset_postgres_missing_server_row_raises():
    cur = _RecordingCursor(server_row=None)
    with pytest.raises(SystemExit, match="no Server row"):
        rd._reset_postgres(cur, _EXPECTED_UUID, [_EXPECTED_UUID], bm=True)


def test_vm_branch_uses_sim_uuid(monkeypatch):
    fleet = _vm_fleet()
    seen: dict[str, object] = {}

    monkeypatch.setattr(
        rd,
        "get_settings",
        lambda: SimpleNamespace(
            stores=SimpleNamespace(hub_database_url="postgresql://x", bridge_redis_url="redis://x")
        ),
    )

    def _fake_discover(cur, dev):
        seen["device_id"] = dev
        return [(sim_device_uuid(0), "gpu-1", "zone-1")]

    def _fake_cycle(name):
        seen["cycled"] = name
        return 0

    def _fake_release(dsn, device_ids):
        seen["released_before_cycle"] = "cycled" not in seen
        seen["release_devices"] = device_ids

    monkeypatch.setattr(rd, "_discover_affected_devices", _fake_discover)
    monkeypatch.setattr(rd, "_release_ufm_memberships", _fake_release)
    monkeypatch.setattr(rd, "_power_cycle", _fake_cycle)
    monkeypatch.setattr(rd, "_reset_postgres", lambda *a, **k: {})
    monkeypatch.setattr(rd, "_reset_redis", lambda *a, **k: {})

    class _Cur:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    class _Conn:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def cursor(self):
            return _Cur()

        def commit(self):
            pass

    monkeypatch.setattr(rd.psycopg, "connect", lambda dsn: _Conn())
    rd._main_vm(fleet, "gpu-1")
    assert seen["device_id"] == sim_device_uuid(0)
    assert seen["cycled"] == "gpu-1"
    assert seen["release_devices"] == [sim_device_uuid(0)]
    assert seen["released_before_cycle"] is True


class _NullConn:
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def cursor(self):
        return self

    def commit(self):
        pass


def test_baremetal_branch_releases_ufm_memberships_before_any_reset(monkeypatch):
    calls: list[tuple[str, object]] = []
    monkeypatch.setattr(
        rd,
        "get_settings",
        lambda: SimpleNamespace(
            stores=SimpleNamespace(hub_database_url="postgresql://x", bridge_redis_url="redis://x")
        ),
    )
    monkeypatch.setattr(rd.psycopg, "connect", lambda dsn: _NullConn())
    monkeypatch.setattr(rd, "_discover_affected_devices", lambda cur, dev: [(dev, "bench-1", "zone-1")])
    monkeypatch.setattr(rd, "_release_ufm_memberships", lambda dsn, ids: calls.append(("release", ids)))
    monkeypatch.setattr(rd, "load_bmc_creds", lambda name: calls.append(("creds", name)))
    monkeypatch.setattr(rd.bm_power, "boot_into_live", lambda n, *a, **k: calls.append(("boot", n.name)))
    monkeypatch.setattr(rd, "_reset_postgres", lambda *a, **k: calls.append(("postgres", a[2])) or {})
    monkeypatch.setattr(rd, "_reset_redis", lambda *a, **k: calls.append(("redis", a[1])) or {})

    rd._main_baremetal(_bm_fleet(), "bench-1")
    assert calls == [
        ("release", [_EXPECTED_UUID]),
        ("creds", "bench-1"),
        ("boot", "bench-1"),
        ("postgres", [_EXPECTED_UUID]),
        ("redis", [(_EXPECTED_UUID, "zone-1")]),
    ]


_DEP = "dep-1"


_JOB_DONE = ("job-1", "COMPLETED", None)


class _UfmDb:
    def __init__(
        self, *, table: bool = True, rows: list[list[object]] | None = None, job: tuple[object, ...] | None = _JOB_DONE
    ):
        self.table = table
        self.rows = rows or []
        self.job = job
        self.membership_reads = 0
        self.job_reads = 0
        self.writes: list[str] = []

    def connect(self, dsn):
        return _UfmConn(self)


class _UfmConn:
    def __init__(self, db: _UfmDb):
        self.db = db

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def cursor(self):
        return _UfmCursor(self.db)


class _UfmCursor:
    def __init__(self, db: _UfmDb):
        self.db = db
        self._result: list[tuple[object, ...]] = []

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def execute(self, sql, params=None):
        if "to_regclass" in sql:
            self._result = [(self.db.table,)]
        elif "plugin_ufm.membership" in sql:
            assert self.db.table
            self.db.membership_reads += 1
            rows = [tuple(r) for r in self.db.rows]
            if "m.status = 'released'" in sql:
                rows = [r for r in rows if r[2] == "released"]
            elif "m.status = ANY" in sql:
                rows = [r for r in rows if r[2] in params[1]]
            self._result = rows
        elif '"LifecycleJob"' in sql:
            assert "'Deprovision'" in sql
            self.db.job_reads += 1
            self._result = [tuple(self.db.job)] if self.db.job else []
        else:
            self.db.writes.append(sql)
            self._result = []

    def fetchone(self):
        return self._result[0] if self._result else None

    def fetchall(self):
        return self._result


class _FakeHub:
    def __init__(self, db: _UfmDb, *, answers=None, on_deprovision=None, sign_in_error=None):
        self.db = db
        self.answers = list(answers or [(200, {"jobId": "j"})])
        self.on_deprovision = on_deprovision
        self.sign_in_error = sign_in_error
        self.deprovisioned: list[str] = []

    def sign_in(self):
        if self.sign_in_error:
            raise self.sign_in_error

    def deprovision(self, deployment_id):
        self.deprovisioned.append(deployment_id)
        answer = self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]
        if answer[0] == 200 and self.on_deprovision:
            self.on_deprovision(self.db)
        return answer


class _Clock:
    def __init__(self):
        self.t = 0.0
        self.sleeps = 0

    def now(self):
        return self.t

    def sleep(self, s):
        self.sleeps += 1
        self.t += s


def _row(status, *, open_=True, plan="p1", error=None):
    return [_DEP, sim_device_uuid(0), status, error, plan, open_]


def _wire(monkeypatch, db: _UfmDb, hub: _FakeHub | None):
    monkeypatch.setattr(rd.psycopg, "connect", db.connect)
    monkeypatch.setattr(rd, "HubClient", lambda: hub if hub is not None else pytest.fail("hub must not be called"))


def test_ufm_holding_membership_ends_the_deployment_through_the_hub_and_waits_for_release(monkeypatch):
    db = _UfmDb(rows=[_row("applied")])
    clock = _Clock()

    def started(db_):
        db_.rows = [_row("release_pending", open_=False, plan="p2")]

    hub = _FakeHub(db, on_deprovision=started)
    _wire(monkeypatch, db, hub)
    original_sleep = clock.sleep

    def sleep_then_release(s):
        original_sleep(s)
        if clock.sleeps == 2:
            db.rows = [_row("released", open_=False, plan="p2")]

    rd._release_ufm_memberships("dsn", [sim_device_uuid(0)], now=clock.now, sleep=sleep_then_release)
    assert hub.deprovisioned == [_DEP]
    assert clock.sleeps == 2
    assert db.writes == []


def test_ufm_no_holding_membership_takes_the_sql_path(monkeypatch):
    db = _UfmDb(rows=[])
    _wire(monkeypatch, db, None)
    rd._release_ufm_memberships("dsn", [sim_device_uuid(0)])
    # the holding read and the released read, and no wait loop after them
    assert db.membership_reads == 2


def test_ufm_released_membership_with_a_running_deprovision_waits_for_it_without_a_second_delete(monkeypatch):
    # an end-rental already ran: the plugin released first, the saga still wipes the node (hydrabot, !1446)
    db = _UfmDb(rows=[_row("released")], job=("job-1", "RUNNING", None))
    clock = _Clock()
    _wire(monkeypatch, db, None)
    original_sleep = clock.sleep

    def sleep_then_finish(s):
        original_sleep(s)
        if clock.sleeps == 2:
            db.job = _JOB_DONE

    rd._release_ufm_memberships("dsn", [sim_device_uuid(0)], now=clock.now, sleep=sleep_then_finish)
    assert clock.sleeps == 2
    assert db.writes == []


def test_ufm_released_membership_with_an_ended_deprovision_takes_the_sql_path(monkeypatch):
    db = _UfmDb(rows=[_row("released")])
    _wire(monkeypatch, db, None)
    rd._release_ufm_memberships("dsn", [sim_device_uuid(0)])
    assert db.membership_reads == 2


@pytest.mark.parametrize("status", ["released", "release_pending"])
def test_ufm_membership_of_a_deployment_the_hub_already_ended_waits_for_its_running_deprovision(monkeypatch, status):
    # the hub ends the rental as it dispatches the saga, so mid-deprovision the deployment is already closed
    db = _UfmDb(rows=[_row(status, open_=False)], job=("job-1", "RUNNING", None))
    clock = _Clock()
    _wire(monkeypatch, db, None)
    original_sleep = clock.sleep

    def sleep_then_finish(s):
        original_sleep(s)
        if clock.sleeps == 2:
            db.job = _JOB_DONE
            db.rows = [_row("released", open_=False)]

    rd._release_ufm_memberships("dsn", [sim_device_uuid(0)], now=clock.now, sleep=sleep_then_finish)
    assert clock.sleeps == 2
    assert db.writes == []


def test_ufm_looks_up_the_deprovision_job_once_per_deployment(monkeypatch):
    other_device = [_DEP, sim_device_uuid(1), "released", None, "p1", True]
    db = _UfmDb(rows=[_row("released"), other_device])
    _wire(monkeypatch, db, None)
    rd._release_ufm_memberships("dsn", [sim_device_uuid(0), sim_device_uuid(1)])
    assert db.job_reads == 1


def test_ufm_release_failure_without_an_error_says_so(monkeypatch):
    db = _UfmDb(rows=[_row("applied")])
    _wire(
        monkeypatch,
        db,
        _FakeHub(db, on_deprovision=lambda db_: setattr(db_, "rows", [_row("release_failed", plan="p2")])),
    )
    with pytest.raises(SystemExit, match=r"release of deployment dep-1 failed \(no error recorded\)"):
        rd._release_ufm_memberships("dsn", [sim_device_uuid(0)], now=_Clock().now, sleep=_Clock().sleep)


def test_ufm_released_membership_of_an_ended_deployment_with_no_running_job_takes_the_sql_path(monkeypatch):
    db = _UfmDb(rows=[_row("released", open_=False)])
    _wire(monkeypatch, db, None)
    rd._release_ufm_memberships("dsn", [sim_device_uuid(0)])
    assert db.membership_reads == 2


def test_ufm_released_membership_whose_deprovision_never_ends_times_out(monkeypatch):
    db = _UfmDb(rows=[_row("released")], job=("job-1", "RUNNING", None))
    clock = _Clock()
    _wire(monkeypatch, db, None)
    with pytest.raises(SystemExit) as exc:
        rd._release_ufm_memberships("dsn", [sim_device_uuid(0)], now=clock.now, sleep=clock.sleep)
    assert "is still running after 300s (job job-1 is RUNNING)" in str(exc.value)


def test_ufm_table_absent_takes_the_sql_path(monkeypatch):
    db = _UfmDb(table=False)
    _wire(monkeypatch, db, None)
    rd._release_ufm_memberships("dsn", [sim_device_uuid(0)])
    assert db.membership_reads == 0


def test_ufm_unreachable_hub_fails_with_the_recovery(monkeypatch):
    db = _UfmDb(rows=[_row("applied")])
    hub = _FakeHub(db, sign_in_error=rd.HubUnreachable("Hub API not reachable at http://127.0.0.1:3000"))
    _wire(monkeypatch, db, hub)
    with pytest.raises(SystemExit) as exc:
        rd._release_ufm_memberships("dsn", [sim_device_uuid(0)])
    msg = str(exc.value)
    assert "not reachable" in msg
    assert f"DELETE /api/v1/deployments/{_DEP}/deprovision" in msg
    assert "plugin_ufm.membership" in msg
    assert "remove its GUIDs from the partition" in msg
    assert "local:reset" not in msg
    assert hub.deprovisioned == []


def test_ufm_hub_refusal_fails_with_the_recovery(monkeypatch):
    db = _UfmDb(rows=[_row("applied")])
    hub = _FakeHub(db, answers=[(404, {"message": "Deployment not found"})])
    _wire(monkeypatch, db, hub)
    with pytest.raises(SystemExit, match=r"refused to end deployment dep-1 \(404.*plugin_ufm\.membership"):
        rd._release_ufm_memberships("dsn", [sim_device_uuid(0)])


def test_ufm_in_flight_operation_is_retried_until_the_hub_accepts(monkeypatch):
    db = _UfmDb(rows=[_row("apply_pending")])
    clock = _Clock()

    def released(db_):
        db_.rows = [_row("released", open_=False, plan="p2")]

    hub = _FakeHub(db, answers=[(409, {}), (409, {}), (200, {})], on_deprovision=released)
    _wire(monkeypatch, db, hub)
    rd._release_ufm_memberships("dsn", [sim_device_uuid(0)], now=clock.now, sleep=clock.sleep)
    assert hub.deprovisioned == [_DEP, _DEP, _DEP]


def test_ufm_release_that_never_finishes_times_out_with_the_row_cleanup_only(monkeypatch):
    db = _UfmDb(rows=[_row("applied")])
    clock = _Clock()

    def started(db_):
        db_.rows = [_row("release_pending", plan="p2")]

    _wire(monkeypatch, db, _FakeHub(db, on_deprovision=started))
    with pytest.raises(SystemExit) as exc:
        rd._release_ufm_memberships(
            "dsn", [sim_device_uuid(0)], timeout_s=30, poll_s=5, now=clock.now, sleep=clock.sleep
        )
    msg = str(exc.value)
    assert "still release_pending after 30s" in msg
    assert "clear the plugin_ufm.membership row of deployment dep-1 and remove its GUIDs from the partition" in msg
    assert "ufm-sim" in msg
    assert "DELETE" not in msg


def test_ufm_fails_fast_on_a_new_release_failure_not_on_the_one_it_found(monkeypatch):
    db = _UfmDb(rows=[_row("release_failed", plan="p1", error="old")])
    clock = _Clock()

    def failed_again(db_):
        db_.rows = [_row("release_failed", plan="p2", error="UFM answered 500")]

    _wire(monkeypatch, db, _FakeHub(db, on_deprovision=failed_again))
    with pytest.raises(SystemExit) as exc:
        rd._release_ufm_memberships("dsn", [sim_device_uuid(0)], now=clock.now, sleep=clock.sleep)
    msg = str(exc.value)
    assert "release of deployment dep-1 failed (UFM answered 500)" in msg
    assert "remove its GUIDs from the partition" in msg
    assert "DELETE" not in msg
    assert clock.sleeps == 0


def test_ufm_membership_of_an_ended_deployment_names_the_row_and_the_partition(monkeypatch):
    db = _UfmDb(rows=[_row("applied", open_=False)])
    _wire(monkeypatch, db, None)
    with pytest.raises(SystemExit) as exc:
        rd._release_ufm_memberships("dsn", [sim_device_uuid(0)])
    msg = str(exc.value)
    assert "already ended" in msg
    assert "clear the plugin_ufm.membership row of deployment dep-1 and remove its GUIDs from the partition" in msg
    assert "DELETE" not in msg


def _released_before_the_saga(db_: _UfmDb, job=("job-1", "RUNNING", None)) -> None:
    db_.rows = [_row("released", open_=False, plan="p2")]
    db_.job = job


def test_ufm_waits_for_the_deprovision_job_after_the_membership_is_released(monkeypatch):
    db = _UfmDb(rows=[_row("applied")])
    clock = _Clock()
    _wire(monkeypatch, db, _FakeHub(db, on_deprovision=_released_before_the_saga))
    original_sleep = clock.sleep

    def sleep_then_complete(s):
        original_sleep(s)
        if clock.sleeps == 3:
            db.job = _JOB_DONE

    rd._release_ufm_memberships("dsn", [sim_device_uuid(0)], now=clock.now, sleep=sleep_then_complete)
    assert clock.sleeps == 3
    assert db.writes == []


def test_ufm_deprovision_job_that_never_ends_times_out_without_a_cleanup_hint(monkeypatch):
    db = _UfmDb(rows=[_row("applied")])
    clock = _Clock()
    _wire(monkeypatch, db, _FakeHub(db, on_deprovision=_released_before_the_saga))
    with pytest.raises(SystemExit) as exc:
        rd._release_ufm_memberships(
            "dsn", [sim_device_uuid(0)], timeout_s=30, poll_s=5, now=clock.now, sleep=clock.sleep
        )
    msg = str(exc.value)
    assert "deprovision of deployment dep-1 is still running after 30s (job job-1 is RUNNING)" in msg
    assert "wait for it to end" in msg
    assert "DELETE" not in msg
    assert "plugin_ufm.membership" not in msg
    assert clock.sleeps == 6


def test_ufm_deprovision_job_that_fails_exits_with_the_job_error(monkeypatch):
    db = _UfmDb(rows=[_row("applied")])
    clock = _Clock()
    _wire(
        monkeypatch,
        db,
        _FakeHub(db, on_deprovision=lambda db_: _released_before_the_saga(db_, ("job-1", "FAILED", "wipe failed"))),
    )
    with pytest.raises(SystemExit) as exc:
        rd._release_ufm_memberships("dsn", [sim_device_uuid(0)], now=clock.now, sleep=clock.sleep)
    msg = str(exc.value)
    assert "deprovision of deployment dep-1 ended FAILED (job job-1: wipe failed)" in msg
    assert "run the reset again" in msg
    assert "plugin_ufm.membership" not in msg
    assert clock.sleeps == 0


def test_ufm_aborted_deprovision_with_a_held_membership_names_the_row_to_clear(monkeypatch):
    db = _UfmDb(rows=[_row("applied")])
    clock = _Clock()

    def aborted_while_pending(db_):
        db_.rows = [_row("release_pending", open_=False, plan="p2")]
        db_.job = ("job-1", "ABORTED", None)

    _wire(monkeypatch, db, _FakeHub(db, on_deprovision=aborted_while_pending))
    with pytest.raises(SystemExit) as exc:
        rd._release_ufm_memberships("dsn", [sim_device_uuid(0)], now=clock.now, sleep=clock.sleep)
    msg = str(exc.value)
    assert "ended ABORTED (job job-1: no error recorded)" in msg
    assert "clear the plugin_ufm.membership row of deployment dep-1 and remove its GUIDs from the partition" in msg
    assert "run the reset again" not in msg


def test_ufm_missing_deprovision_job_counts_as_running(monkeypatch):
    db = _UfmDb(rows=[_row("applied")])
    clock = _Clock()
    _wire(monkeypatch, db, _FakeHub(db, on_deprovision=lambda db_: _released_before_the_saga(db_, None)))
    with pytest.raises(SystemExit, match=r"still running after 30s \(the hub has no Deprovision job for it\)"):
        rd._release_ufm_memberships(
            "dsn", [sim_device_uuid(0)], timeout_s=30, poll_s=5, now=clock.now, sleep=clock.sleep
        )
