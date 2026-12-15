from __future__ import annotations

import re
from pathlib import Path

import pytest
from local.prisma_schema import hub_prisma_schema, quoted_sql_identifiers, sql_schema_violations
from local.seed.infiniband import UFM_PORT_NAME

_APPS = Path(__file__).resolve().parents[2]
PY_RESET = _APPS / "local-sim" / "scripts" / "local" / "reset_device.py"
TS_RESET = _APPS / "local-lab" / "src" / "fleet" / "fleet-reset.service.ts"
TS_SAGA_TOPOLOGY = _APPS / "local-lab" / "src" / "queues" / "saga-topology.ts"
TS_UFM_SIM_HELPERS = _APPS / "local-sim" / "tests" / "ts-e2e" / "ufm-sim.ts"

_PY_TOP_LEVEL = r"(?=^(?:def |class |@|#|[A-Za-z_]))"
_BAREMETAL_BRANCH = "\n    if bm:"

_PY_SAGA_CONST = re.compile(r"^_SAGA_(\w+)\s*=\s*\(([^)]*)\)", re.M)
_TS_TOPOLOGY_ARRAY = re.compile(r"export const (\w+)(?:\s*:[^=]+)?\s*=\s*\[([^\]]*)\]")
_TS_TOPOLOGY_STRING = re.compile(r"export const (\w+)\s*=\s*'([^']*)'")
_TS_QUEUE_KEY_CALL = re.compile(r"queueKey\(\s*(\w+),\s*'([^']+)',\s*`([^`]*)`")
_LITERAL_MEMBER = re.compile(r"""['"]([^'"]+)['"]""")
_PY_FSTRING = re.compile(r'f"([^"]*)"')
_TS_TEMPLATE = re.compile(r"`([^`]*)`")
_PY_PLACEHOLDER = re.compile(r"\{[^}]*\}")
_TS_PLACEHOLDER = re.compile(r"\$\{[^}]*\}")

_SAGA_CONST_NAMES = {"QUEUES", "QUEUE_LISTS", "QUEUE_ZSETS", "QUEUE_SETS"}
_TS_TOPOLOGY_CONST_NAMES = {
    "QUEUES": "SAGA_QUEUE_NAMES",
    "QUEUE_LISTS": "QUEUE_LIST_STATES",
    "QUEUE_ZSETS": "QUEUE_ZSET_STATES",
    "QUEUE_SETS": "QUEUE_SET_STATES",
}
_MIN_COLONS_FOR_REDIS_KEY = 2


def _py_source() -> str:
    return PY_RESET.read_text()


def _ts_source() -> str:
    return TS_RESET.read_text()


def _ts_topology_source() -> str:
    return TS_SAGA_TOPOLOGY.read_text()


def _py_region(pattern: str) -> str:
    match = re.search(rf"{pattern}.*?{_PY_TOP_LEVEL}", _py_source(), re.M | re.S)
    assert match, f"{pattern} not found in {PY_RESET}"
    return match.group(0)


def _ts_method(name: str) -> str:
    match = re.search(
        rf"^  (?:private )?async {name}\(.*?(?=^  (?:private )?async |^\}})",
        _ts_source(),
        re.M | re.S,
    )
    assert match, f"{name} not found in {TS_RESET}"
    return match.group(0)


def _py_postgres_shared_and_baremetal_regions() -> tuple[str, str]:
    reset = _py_region(r"^def _reset_postgres\(")
    assert _BAREMETAL_BRANCH in reset, f"baremetal branch marker missing from _reset_postgres in {PY_RESET}"
    shared, baremetal = reset.split(_BAREMETAL_BRANCH, 1)
    sibling = _py_region(r"^_OPEN_SIBLING_SERVERS\b")
    discover = _py_region(r"^def _discover_affected_devices\(")
    return sibling + shared + discover, baremetal


def _saga_constants(source: str, pattern: re.Pattern[str]) -> dict[str, list[str]]:
    return {m.group(1): _LITERAL_MEMBER.findall(m.group(2)) for m in pattern.finditer(source)}


def _redis_key_shapes(source: str, literal: re.Pattern[str], placeholder: re.Pattern[str]) -> set[str]:
    shapes = {placeholder.sub("%s", lit) for lit in literal.findall(source)}
    return {s for s in shapes if s.count(":") >= _MIN_COLONS_FOR_REDIS_KEY}


def test_postgres_identifiers_match_between_python_and_typescript():
    shared, _ = _py_postgres_shared_and_baremetal_regions()
    python_ids = quoted_sql_identifiers(shared)
    typescript_ids = quoted_sql_identifiers(_ts_method("resetPostgres") + _ts_method("discoverAffectedDevices"))

    assert python_ids, "no quoted identifiers extracted from the python reset"
    assert typescript_ids, "no quoted identifiers extracted from the typescript reset"
    assert python_ids == typescript_ids, (
        f"reset drift — python-only: {sorted(python_ids - typescript_ids)}, "
        f"typescript-only: {sorted(typescript_ids - python_ids)}"
    )


def test_python_reset_sql_matches_hub_prisma_schema():
    violations = sql_schema_violations(_py_region(r"^_OPEN_SIBLING_SERVERS\b") + _py_region(r"^def _reset_postgres\("))
    violations += sql_schema_violations(_py_region(r"^def _discover_affected_devices\("))
    assert not violations, f"{PY_RESET.name} drifted from the hub prisma schema:\n  " + "\n  ".join(violations)


def test_typescript_reset_sql_matches_hub_prisma_schema():
    violations = sql_schema_violations(_ts_method("resetPostgres"))
    violations += sql_schema_violations(_ts_method("discoverAffectedDevices"))
    assert not violations, f"{TS_RESET.name} drifted from the hub prisma schema:\n  " + "\n  ".join(violations)


def test_ufm_release_sql_names_hub_columns_that_exist_in_both_resets():
    py = _py_region(r"^def _ufm_memberships") + _py_region(r"^def _deprovision_job")
    ts = _ts_method("ufmMemberships") + _ts_method("deprovisionJob")
    for name, sql in ((PY_RESET.name, py), (TS_RESET.name, ts)):
        assert '"Deployment"' in sql and '"LifecycleJob"' in sql, f"{name} no longer reads the hub tables"
        violations = sql_schema_violations(sql)
        assert not violations, f"{name} ufm release drifted from the hub prisma schema:\n  " + "\n  ".join(violations)


def test_baremetal_only_reset_stays_scoped_to_interface_ip_cleanup():
    shared, baremetal = _py_postgres_shared_and_baremetal_regions()
    extra_tables = (quoted_sql_identifiers(baremetal) - quoted_sql_identifiers(shared)) & hub_prisma_schema().tables
    assert extra_tables == {"Interface", "IpAddress"}, (
        f"the python-only baremetal reset branch grew new tables {sorted(extra_tables)} — "
        f"decide whether {TS_RESET.name} needs them before widening this assertion"
    )


def _ts_saga_constants() -> dict[str, list[str]]:
    arrays = {
        m.group(1): _LITERAL_MEMBER.findall(m.group(2)) for m in _TS_TOPOLOGY_ARRAY.finditer(_ts_topology_source())
    }
    return {parity: arrays[ts_name] for parity, ts_name in _TS_TOPOLOGY_CONST_NAMES.items() if ts_name in arrays}


def _ts_queue_key_shapes() -> set[str]:
    strings = dict(_TS_TOPOLOGY_STRING.findall(_ts_topology_source()))
    shapes = set()
    for prefix_const, name, suffix in _TS_QUEUE_KEY_CALL.findall(_ts_method("resetRedis")):
        prefix = strings.get(prefix_const)
        assert prefix, f"{prefix_const} not resolvable from {TS_SAGA_TOPOLOGY.name}"
        shapes.add(_TS_PLACEHOLDER.sub("%s", f"{prefix}:{name}:{suffix}"))
    return shapes


def test_saga_queue_constants_match_between_python_and_typescript():
    python_consts = _saga_constants(_py_source(), _PY_SAGA_CONST)
    typescript_consts = _ts_saga_constants()

    assert set(python_consts) == _SAGA_CONST_NAMES, f"unexpected python saga constants: {sorted(python_consts)}"
    assert set(typescript_consts) == _SAGA_CONST_NAMES, (
        f"unexpected typescript saga constants: {sorted(typescript_consts)}"
    )
    assert python_consts == typescript_consts
    assert "SAGA_QUEUE_NAMES" in _ts_method("resetRedis"), "resetRedis must consume the shared saga topology"


def test_redis_key_shapes_match_between_python_and_typescript():
    python_keys = _redis_key_shapes(_py_region(r"^def _reset_redis\("), _PY_FSTRING, _PY_PLACEHOLDER)
    typescript_keys = (
        _redis_key_shapes(_ts_method("resetRedis"), _TS_TEMPLATE, _TS_PLACEHOLDER) | _ts_queue_key_shapes()
    )

    assert python_keys, "no redis key shapes extracted from the python reset"
    assert python_keys == typescript_keys, (
        f"redis key drift — python-only: {sorted(python_keys - typescript_keys)}, "
        f"typescript-only: {sorted(typescript_keys - python_keys)}"
    )


# The ufm release protocol is written twice (this reset and the control center's), against a status set the ufm
# plugin owns; these pins make a change in any one copy fail until the others follow (hydrabot, !1446).
TS_UFM_REPOSITORY = _APPS.parent / "packages" / "plugins" / "ufm" / "backend" / "ufm-partition.repository.ts"
_needs_ufm_plugin = pytest.mark.skipif(
    not TS_UFM_REPOSITORY.is_file(), reason="packages/plugins/ufm is absent (public-mirror tree)"
)


def _members(pattern: str, source: str) -> list[str]:
    match = re.search(pattern, source, re.S | re.M)
    assert match, f"no match for {pattern!r}"
    members = _LITERAL_MEMBER.findall(match.group(1))
    assert members, f"{pattern!r} matched an empty list"
    return members


@_needs_ufm_plugin
def test_ufm_holding_statuses_match_the_plugin_in_both_resets():
    plugin = _members(r"const HOLDING_STATUSES[^=]*=\s*\[(.*?)\]", TS_UFM_REPOSITORY.read_text())
    python = _members(r"^_UFM_HOLDING_STATUSES\s*=\s*\((.*?)\)", _py_source())
    typescript = _members(r"const UFM_HOLDING_STATUSES\s*=\s*\[(.*?)\]", _ts_source())
    assert "released" not in plugin, "a released membership holds no GUIDs"
    assert python == plugin, f"reset_device.py drifted from the ufm plugin: {python} != {plugin}"
    assert typescript == plugin, f"fleet-reset.service.ts drifted from the ufm plugin: {typescript} != {plugin}"


def test_ufm_release_protocol_constants_match_between_python_and_typescript():
    py, ts = _py_source(), _ts_source()
    assert _members(r"^_JOB_FAILED_PHASES\s*=\s*\((.*?)\)", py) == _members(
        r"const JOB_FAILED_PHASES\s*=\s*\[(.*?)\]", ts
    )
    terminal = re.search(r"const TERMINAL[^=]*=\s*\{(.*?)\}", ts, re.S)
    assert terminal, "fleet-reset.service.ts lost its TERMINAL map"
    ended = re.findall(r"(\w+):\s*true", terminal.group(1))
    py_ended_src = re.search(r"^_JOB_ENDED\s*=\s*\((.*?)\)", py, re.M).group(1)
    py_ended = _LITERAL_MEMBER.findall(py_ended_src)
    if "*_JOB_FAILED_PHASES" in py_ended_src:
        py_ended += _members(r"^_JOB_FAILED_PHASES\s*=\s*\((.*?)\)", py)
    assert sorted(py_ended) == sorted(ended), f"reset_device.py _JOB_ENDED {py_ended} != TERMINAL {ended}"
    py_timeout = float(re.search(r"^_UFM_RELEASE_TIMEOUT_S\s*=\s*([\d.]+)", py, re.M).group(1))
    py_poll = float(re.search(r"^_UFM_RELEASE_POLL_S\s*=\s*([\d.]+)", py, re.M).group(1))
    ts_timeout = int(re.search(r"ufmReleaseTimeoutMs\s*=\s*([\d_]+)", ts).group(1).replace("_", ""))
    ts_poll = int(re.search(r"ufmReleasePollMs\s*=\s*([\d_]+)", ts).group(1).replace("_", ""))
    assert (py_timeout * 1000, py_poll * 1000) == (ts_timeout, ts_poll)


def _ts_function_sql(name: str, source: str) -> str:
    match = re.search(rf"(?:async function |async ){name}\(.*?`([^`]*)`", source, re.S)
    assert match, f"no SQL found in {name}"
    return " ".join(match.group(1).split())


@_needs_ufm_plugin
def test_scenario_guid_selection_matches_the_plugin():
    plugin = _ts_function_sql("infinibandGuids", TS_UFM_REPOSITORY.read_text())
    scenario = _ts_function_sql("deviceIbGuids", TS_UFM_SIM_HELPERS.read_text())
    for fragment in ("name LIKE 'mlx5\\\\_%' ESCAPE '\\\\'", "\"linkType\" = 'INFINIBAND'", '"deletedAt" IS NULL'):
        assert fragment in plugin, f"the plugin's infinibandGuids lost {fragment!r}"
    assert scenario == plugin, f"ufm-sim.ts deviceIbGuids drifted from the plugin:\n  {scenario}\n  {plugin}"


def _like_to_regex(pattern: str, escape: str) -> str:
    out, chars = [], iter(pattern)
    for ch in chars:
        if ch == escape:
            out.append(re.escape(next(chars)))
        else:
            out.append({"%": ".*", "_": "."}.get(ch, re.escape(ch)))
    return "".join(out)


@_needs_ufm_plugin
def test_seeded_port_name_passes_the_plugin_guid_filter():
    sql = _ts_function_sql("infinibandGuids", TS_UFM_REPOSITORY.read_text()).replace("\\\\", "\\")
    like = re.search(r"name LIKE '([^']*)' ESCAPE '([^']*)'", sql)
    assert like, "the plugin's infinibandGuids no longer filters by name"
    assert re.fullmatch(_like_to_regex(like.group(1), like.group(2)), UFM_PORT_NAME), (
        f"the seed's {UFM_PORT_NAME!r} fails the plugin's name LIKE '{like.group(1)}'"
    )
    assert not re.fullmatch(_like_to_regex(like.group(1), like.group(2)), "mlx5x0")


def test_ufm_release_protocol_reads_and_calls_the_same_things_in_both_resets():
    # the python reset escapes the quotes of its single-quoted SQL strings
    py, ts = _py_source().replace("\\'", "'"), _ts_source()
    for fragment in (
        "/api/v1/deployments/",
        "/deprovision",
        "FROM plugin_ufm.membership m",
        'LEFT JOIN "Deployment" d ON d.id = m.deployment_id',
        "m.deployment_id, m.device_id, m.status, m.last_error, m.last_plan_id",
        "\"jobType\" = 'Deprovision'",
        "m.status = 'released'",
    ):
        assert fragment in py, f"reset_device.py lost {fragment!r}"
        assert fragment in ts, f"fleet-reset.service.ts lost {fragment!r}"


# The protocol's steps in the order both copies run them: (what it is, python marker, typescript marker).
_UFM_RELEASE_STEPS = (
    ("read the holding memberships", "m.status = ANY", "m.status = ANY"),
    ("read the released ones", "m.status = 'released'", "m.status = 'released'"),
    ("look for an in-flight deprovision job", "_deprovision_job(", "this.deprovisionJob("),
    ("refuse a holding membership of an ended deployment", "if not m.deployment_open", "!m.deployment_open"),
    ("sign in to the hub", "client.sign_in()", "hubApiSignIn("),
    ("end the rental", "client.deprovision(", "'DELETE'"),
    ("retry a 409 until the deadline", "code == 409 and now() < deadline", "code === 409 && Date.now() < deadline"),
    (
        "fail on a release that failed under a new plan",
        'r.status == "release_failed" and r.last_plan_id != plan_before',
        "r.status === 'release_failed' && r.last_plan_id !== planBefore",
    ),
    (
        "fail on a failed or aborted deprovision job",
        "job.phase not in _JOB_FAILED_PHASES",
        "JOB_FAILED_PHASES.includes",
    ),
    (
        "finish once nothing holds and no job runs",
        "if not pending and not running",
        "pending.length === 0 && running.length === 0",
    ),
    ("give up at the deadline", "now() >= deadline", "Date.now() >= deadline"),
)


def _in_order(source: str, markers: list[str]) -> list[str]:
    """The markers not found after the previous one: empty when all appear, in this order."""
    at, missing = 0, []
    for marker in markers:
        found = source.find(marker, at)
        if found == -1:
            missing.append(marker)
        else:
            at = found + len(marker)
    return missing


def test_ufm_release_protocol_runs_its_steps_in_the_same_order_in_both_resets():
    py = _py_region(r"^def _release_ufm_memberships\(")
    ts = _ts_method("releaseUfmMemberships")
    assert _in_order(py, [p for _, p, _ in _UFM_RELEASE_STEPS]) == [], "reset_device.py moved or lost a step"
    assert _in_order(ts, [t for _, _, t in _UFM_RELEASE_STEPS]) == [], "fleet-reset.service.ts moved or lost a step"
