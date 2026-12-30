from types import SimpleNamespace

import pytest
from local import fleet as fleet_mod
from local import process_utils
from local.derived import managed_tag_for_slot
from local.host_names import DOMAIN_NS, LEGACY_DOMAIN_NS, LEGACY_MANAGED_TAG


def test_tag_slot0_unsuffixed():
    assert managed_tag_for_slot(0) == "hydraos-local"


def test_tag_slot2():
    assert managed_tag_for_slot(2) == "hydraos-local-s2"


def _tag_xml(tag: str, ns: str = DOMAIN_NS) -> tuple[str, str]:
    return ns, f"<sim:managed xmlns:sim='{ns}'>{tag}</sim:managed>"


def _fake_virsh(domains: dict[str, tuple[str, str] | None]):
    class _Res:
        def __init__(self, stdout: str):
            self.stdout = stdout

    def _virsh(*args, **_kwargs):
        if args[:3] == ("list", "--all", "--name"):
            return _Res("\n".join(domains))
        if args[0] == "domuuid":
            return _Res("uuid" if args[1] in domains else "")
        if args[0] == "metadata":
            ns, xml = domains.get(args[1]) or ("", "")
            return _Res(xml if args[3] == ns else "")
        raise AssertionError(f"unexpected virsh call: {args}")

    return _virsh


@pytest.fixture
def on_slot(monkeypatch):
    def _wire(slot: int, domains: dict[str, tuple[str, str] | None]) -> None:
        monkeypatch.setattr(fleet_mod, "virsh", _fake_virsh(domains))
        monkeypatch.setattr(process_utils, "virsh", _fake_virsh(domains))
        monkeypatch.setattr(process_utils, "get_settings", lambda: SimpleNamespace(sim=SimpleNamespace(slot=slot)))

    return _wire


def test_tagged_domains_scoped_to_own_tag(on_slot):
    domains = {"cpu-1": _tag_xml("hydraos-local"), "s2-cpu-1": _tag_xml("hydraos-local-s2"), "unmanaged": None}
    on_slot(0, domains)
    assert fleet_mod.hydraos_tagged_domains() == ["cpu-1"]
    on_slot(2, domains)
    assert fleet_mod.hydraos_tagged_domains() == ["s2-cpu-1"]


def test_tagged_domains_include_this_slots_pre_rebrand_domains(on_slot):
    on_slot(
        2,
        {
            "s2-new": _tag_xml("hydraos-local-s2"),
            "s2-old": _tag_xml(f"{LEGACY_MANAGED_TAG}-s2", LEGACY_DOMAIN_NS),
            "s3-old": _tag_xml(f"{LEGACY_MANAGED_TAG}-s3", LEGACY_DOMAIN_NS),
            "cpu-old": _tag_xml(LEGACY_MANAGED_TAG, LEGACY_DOMAIN_NS),
        },
    )
    assert fleet_mod.hydraos_tagged_domains() == ["s2-new", "s2-old"]


@pytest.mark.parametrize(
    ("tag", "ns"),
    [("hydraos-local-s2", DOMAIN_NS), (f"{LEGACY_MANAGED_TAG}-s2", LEGACY_DOMAIN_NS)],
    ids=["current", "pre-rebrand"],
)
def test_slot_owns_a_domain_under_either_name(on_slot, tag, ns):
    on_slot(2, {"s2-cpu-1": _tag_xml(tag, ns)})
    assert process_utils._require_slot_owned("s2-cpu-1") is True


@pytest.mark.parametrize(
    ("tag", "ns"),
    [("hydraos-local-s3", DOMAIN_NS), (f"{LEGACY_MANAGED_TAG}-s3", LEGACY_DOMAIN_NS)],
    ids=["current", "pre-rebrand"],
)
def test_a_sibling_slots_domain_is_a_conflict_under_either_name(on_slot, tag, ns):
    on_slot(2, {"s2-cpu-1": _tag_xml(tag, ns)})
    with pytest.raises(process_utils.SlotConflictError):
        process_utils._require_slot_owned("s2-cpu-1")


def test_current_namespace_wins_when_a_domain_carries_both(on_slot, monkeypatch):
    def _virsh(*args, **_kwargs):
        if args[0] == "domuuid":
            return SimpleNamespace(stdout="uuid")
        ns = args[3]
        tag = "hydraos-local-s2" if ns == DOMAIN_NS else f"{LEGACY_MANAGED_TAG}-s3"
        return SimpleNamespace(stdout=_tag_xml(tag, ns)[1])

    on_slot(2, {})
    monkeypatch.setattr(process_utils, "virsh", _virsh)
    assert process_utils._require_slot_owned("s2-cpu-1") is True
