from __future__ import annotations

import argparse
import json
import types
from pathlib import Path

import pytest
import yaml
from local import fleet as fleet_mod
from local import host_ledger, verify
from local import network as network_mod
from local.applied import AppliedBmNode, AppliedManifest, AppliedNode
from local.host_ledger import LedgerEntry
from local.network import NatRule
from local.schema import Fleet

_NETWORK = {"name": "hydraos-net", "cidr": "192.168.200.0/24", "domain": "sim.local", "bmc_cidr": "192.168.105.0/24"}


def _manifest(nodes: list[AppliedNode], bm_nodes: list[AppliedBmNode] | None = None) -> AppliedManifest:
    return AppliedManifest(
        digest="sha256:x",
        applied_at=1.0,
        source="/x",
        network={"cidr": "192.168.200.0/24", "bmc_cidr": "192.168.105.0/24", "dhcp": False},
        nodes=nodes,
        bm_nodes=bm_nodes or [],
    )


def _bm_anode(name: str = "bm-1") -> AppliedBmNode:
    return AppliedBmNode(
        name=name,
        zone="z",
        pxe_mac="00:00:5e:00:53:a1",
        bmc_ip="10.0.0.20",
        bmc_mac="00:00:5e:00:53:c1",
        arch="amd64",
        fields={},
    )


def _anode(name: str, bmc_ip: str = "192.168.105.10", index: int = 0, seed: str | None = None) -> AppliedNode:
    fields = {} if seed is None else {"seed": seed}
    return AppliedNode(name=name, zone="z", index=index, ip="192.168.200.10", bmc_ip=bmc_ip, fields=fields)


def _lnode(name, domstate="running", ipmi=True, sushy=True, lo=True, vmnet=None) -> verify.NodeLiveState:
    return verify.NodeLiveState(
        name=name, domstate=domstate, ipmi_sim=ipmi, sushy=sushy, lo_alias_present=lo, vmnet_socket_present=vmnet
    )


def _binding(slot: int, bmc: str, data: str, present: bool = True, ledger=()) -> verify.SlotBindings:
    bridge = "br-hydraos" if slot == 0 else f"br-hydraos-s{slot}"
    return verify.SlotBindings(
        slot=slot, bmc_cidr=bmc, data_cidr=data, bridge=bridge, manifest_present=present, ledger=tuple(ledger)
    )


def _live(
    nodes, tagged=None, bootptab=None, lo=None, routes=None, siblings=(), rules=None, ledger=()
) -> verify.LiveState:
    return verify.LiveState(
        nodes=nodes,
        tagged_domains=[] if tagged is None else tagged,
        bootptab_present=bootptab,
        lo_aliases=lo or [],
        reject_routes=routes or [],
        sibling_bindings=None if siblings is None else list(siblings),
        nat_rules=rules,
        ledger=list(ledger),
    )


def _kinds(report: verify.VerifyReport) -> list[verify.FindingKind]:
    return [f.kind for f in report.findings]


def test_all_healthy_linux():
    manifest = _manifest([_anode("gpu-1"), _anode("gpu-2", bmc_ip="192.168.105.11", index=1)])
    live = _live([_lnode("gpu-1"), _lnode("gpu-2")], tagged=["gpu-1", "gpu-2"])

    report = verify.build_verify_report(manifest, live, "linux")

    assert report.status == verify.VerifyStatus.HEALTHY
    assert report.findings == []
    assert report.summary.checked == 2
    assert report.summary.ok == 2
    assert report.summary.findings == 0


def test_macos_all_healthy():
    manifest = _manifest([_anode("gpu-1")])
    live = _live([_lnode("gpu-1", vmnet=True)], tagged=["gpu-1"], bootptab=True)

    report = verify.build_verify_report(manifest, live, "macos")

    assert report.status == verify.VerifyStatus.HEALTHY
    assert report.findings == []


def test_domain_not_running_is_healable():
    manifest = _manifest([_anode("gpu-1")])
    live = _live([_lnode("gpu-1", domstate="shut off")], tagged=["gpu-1"])

    report = verify.build_verify_report(manifest, live, "linux")

    assert report.status == verify.VerifyStatus.FINDINGS
    assert _kinds(report) == [verify.FindingKind.DOMAIN_NOT_RUNNING]
    assert report.findings[0].healable is True
    assert report.findings[0].node == "gpu-1"
    assert report.summary.ok == 0


def test_dormant_node_that_is_shut_off_is_healthy():
    manifest = _manifest([_anode("gpu-1"), _anode("disc-1", bmc_ip="192.168.105.11", index=1, seed="none")])
    live = _live([_lnode("gpu-1"), _lnode("disc-1", domstate="shut off")], tagged=["gpu-1", "disc-1"])

    report = verify.build_verify_report(manifest, live, "linux")

    assert report.status == verify.VerifyStatus.HEALTHY
    assert report.findings == []
    assert report.summary.ok == 2


def test_dormant_node_still_reports_its_daemons_and_a_paused_domain():
    manifest = _manifest([_anode("disc-1", seed="none")])
    live = _live([_lnode("disc-1", domstate="paused", ipmi=False)], tagged=["disc-1"])

    report = verify.build_verify_report(manifest, live, "linux")

    assert _kinds(report) == [verify.FindingKind.DOMAIN_NOT_RUNNING, verify.FindingKind.IPMI_SIM_DOWN]


def test_seeded_node_that_is_shut_off_is_still_a_finding():
    manifest = _manifest(
        [_anode("gpu-1", seed="server"), _anode("onb-1", bmc_ip="192.168.105.11", index=1, seed="commissioning")]
    )
    live = _live(
        [_lnode("gpu-1", domstate="shut off"), _lnode("onb-1", domstate="shut off")], tagged=["gpu-1", "onb-1"]
    )

    report = verify.build_verify_report(manifest, live, "linux")

    assert _kinds(report) == [verify.FindingKind.DOMAIN_NOT_RUNNING, verify.FindingKind.DOMAIN_NOT_RUNNING]


def test_domain_undefined_is_not_healable_and_sole_finding():
    manifest = _manifest([_anode("gpu-1")])
    live = _live([_lnode("gpu-1", domstate="undefined", ipmi=False, sushy=False, lo=False)], tagged=["gpu-1"])

    report = verify.build_verify_report(manifest, live, "linux")

    assert _kinds(report) == [verify.FindingKind.DOMAIN_UNDEFINED]
    assert report.findings[0].healable is False


def test_unusable_virsh_is_one_fleet_finding_not_domain_undefined_per_node():
    manifest = _manifest([_anode("gpu-1"), _anode("gpu-2", bmc_ip="192.168.105.11", index=1)])
    live = verify.LiveState(virsh_error="virsh: version LIBVIRT_PRIVATE_12.0.0 not found")

    report = verify.build_verify_report(manifest, live, "linux")

    assert _kinds(report) == [verify.FindingKind.VIRSH_UNUSABLE]
    assert report.findings[0].node is None
    assert report.findings[0].healable is False
    assert "LIBVIRT_PRIVATE_12.0.0" in report.findings[0].detail
    assert report.summary.ok == 0


def test_daemon_and_alias_findings_are_healable():
    manifest = _manifest([_anode("gpu-1")])
    live = _live([_lnode("gpu-1", ipmi=False, sushy=False, lo=False)], tagged=["gpu-1"])

    report = verify.build_verify_report(manifest, live, "linux")

    assert _kinds(report) == [
        verify.FindingKind.IPMI_SIM_DOWN,
        verify.FindingKind.SUSHY_DOWN,
        verify.FindingKind.LO_ALIAS_MISSING,
    ]
    assert all(f.healable for f in report.findings)


def test_macos_vmnet_socket_missing_is_healable():
    manifest = _manifest([_anode("gpu-1")])
    live = _live([_lnode("gpu-1", vmnet=False)], tagged=["gpu-1"], bootptab=True)

    report = verify.build_verify_report(manifest, live, "macos")

    assert _kinds(report) == [verify.FindingKind.VMNET_SOCKET_MISSING]
    assert report.findings[0].healable is True


def test_macos_bootptab_missing_is_healable_fleet_level():
    manifest = _manifest([_anode("gpu-1")])
    live = _live([_lnode("gpu-1", vmnet=True)], tagged=["gpu-1"], bootptab=False)

    report = verify.build_verify_report(manifest, live, "macos")

    finding = next(f for f in report.findings if f.kind == verify.FindingKind.BOOTPTAB_MISSING)
    assert finding.node is None
    assert finding.healable is True


def test_linux_skips_vmnet_and_bootptab_checks():
    manifest = _manifest([_anode("gpu-1")])
    live = _live([_lnode("gpu-1", vmnet=None)], tagged=["gpu-1"], bootptab=None)

    report = verify.build_verify_report(manifest, live, "linux")

    assert report.status == verify.VerifyStatus.HEALTHY
    assert report.findings == []


def test_manifest_with_empty_rosters_reports_healthy_and_no_planes_on():
    report = verify.build_verify_report(_manifest([]), None, "linux")

    assert report.status == verify.VerifyStatus.HEALTHY
    assert report.planes == verify.VerifyPlanes(vm=False, baremetal=False)
    assert report.findings == []
    assert report.summary.checked == 0


def test_report_planes_follow_the_manifest_rosters():
    vm_only = verify.build_verify_report(_manifest([_anode("gpu-1")]), _live([_lnode("gpu-1")]), "linux")
    assert vm_only.planes == verify.VerifyPlanes(vm=True, baremetal=False)

    both = verify.build_verify_report(_manifest([_anode("gpu-1")], [_bm_anode()]), _live([_lnode("gpu-1")]), "linux")
    assert both.planes == verify.VerifyPlanes(vm=True, baremetal=True)
    assert both.model_dump_wire()["planes"] == {"vm": True, "baremetal": True}


def test_no_manifest_reports_single_non_healable_finding():
    report = verify.build_verify_report(None, None, "linux")

    assert report.status == verify.VerifyStatus.NO_MANIFEST
    assert report.planes is None
    assert _kinds(report) == [verify.FindingKind.NO_MANIFEST]
    assert report.findings[0].healable is False
    assert report.summary.checked == 0
    assert report.summary.findings == 1


def test_orphan_domain_detected_and_not_healable():
    manifest = _manifest([_anode("gpu-1")])
    live = _live([_lnode("gpu-1")], tagged=["gpu-1", "ghost-9"])

    report = verify.build_verify_report(manifest, live, "linux")

    orphans = [f for f in report.findings if f.kind == verify.FindingKind.ORPHAN_DOMAIN]
    assert len(orphans) == 1
    assert orphans[0].node == "ghost-9"
    assert orphans[0].healable is False
    assert report.summary.ok == 1
    assert report.summary.checked == 1


def test_alias_and_route_outside_both_applied_cidrs_are_stale_host_state():
    manifest = _manifest([_anode("gpu-1")])
    live = _live(
        [_lnode("gpu-1")],
        tagged=["gpu-1"],
        lo=["127.0.0.1", "192.168.105.10", "10.20.0.10"],
        routes=["192.168.105.0/24", "10.20.0.0/24"],
    )

    report = verify.build_verify_report(manifest, live, "linux")

    assert _kinds(report) == [verify.FindingKind.STALE_HOST_STATE]
    finding = report.findings[0]
    assert finding.node is None
    assert finding.healable is False
    assert "10.20.0.10" in finding.detail and "10.20.0.0/24" in finding.detail
    assert "192.168.105" not in finding.detail and "127.0.0.1" not in finding.detail
    assert "by hand" not in finding.detail
    assert report.summary.ok == 1


def _human_lines(monkeypatch, report: verify.VerifyReport) -> list[str]:
    lines: list[str] = []
    monkeypatch.setattr(verify.log, "warn", lines.append)
    verify._emit_human(report)
    return lines


def test_human_output_names_the_sweep_once_for_unowned_stale_host_state(monkeypatch):
    manifest = _manifest([_anode("gpu-1")])
    live = _live([_lnode("gpu-1")], tagged=["gpu-1"], lo=["192.168.105.10", "10.20.0.10"])

    (line,) = _human_lines(monkeypatch, verify.build_verify_report(manifest, live, "linux"))

    assert line.startswith("fleet: stale-host-state — loopback aliases 10.20.0.10 ")
    assert line.count("task sim:host:sweep") == 1
    assert line.endswith(" (task sim:host:sweep)")
    assert "not auto-healable" not in line


def test_ledgered_stale_host_state_is_a_healable_finding():
    manifest = _manifest([_anode("gpu-1")])
    live = _live(
        [_lnode("gpu-1")],
        tagged=["gpu-1"],
        lo=["192.168.105.10", "192.168.145.10"],
        ledger=[LedgerEntry("lo-alias", "192.168.145.10")],
    )

    report = verify.build_verify_report(manifest, live, "linux")

    assert _kinds(report) == [verify.FindingKind.STALE_HOST_STATE]
    assert report.findings[0].healable is True
    assert "192.168.145.10" in report.findings[0].detail


def test_owned_and_unowned_stale_host_state_are_two_findings():
    manifest = _manifest([_anode("gpu-1")])
    live = _live(
        [_lnode("gpu-1")],
        tagged=["gpu-1"],
        lo=["192.168.105.10", "192.168.145.10", "10.20.0.10"],
        ledger=[LedgerEntry("lo-alias", "192.168.145.10")],
    )

    report = verify.build_verify_report(manifest, live, "linux")

    assert [(f.healable, "145.10" in f.detail, "10.20.0.10" in f.detail) for f in report.findings] == [
        (True, True, False),
        (False, False, True),
    ]


def test_stale_host_state_a_siblings_ledger_records_is_not_this_slots_finding():
    manifest = _manifest([_anode("gpu-1")])
    live = _live(
        [_lnode("gpu-1")],
        tagged=["gpu-1"],
        lo=["192.168.105.10", "192.168.145.10", "192.168.146.10", "10.20.0.10"],
        routes=["192.168.147.0/24"],
        rules=[NatRule("forward-accept", "br-hydraos-s3", "192.168.233.0/24")],
        siblings=[
            _binding(
                3,
                "192.168.108.0/24",
                "192.168.203.0/24",
                ledger=[
                    LedgerEntry("lo-alias", "192.168.146.10"),
                    LedgerEntry("bmc-route", "192.168.147.0/24"),
                    LedgerEntry("bridge-nat", "192.168.233.0/24", "br-hydraos-s3"),
                ],
            )
        ],
        ledger=[LedgerEntry("lo-alias", "192.168.145.10")],
    )

    report = verify.build_verify_report(manifest, live, "linux")

    assert [(f.healable, f.detail.split(" lie ")[0]) for f in report.findings] == [
        (True, "loopback aliases 192.168.145.10"),
        (False, "loopback aliases 10.20.0.10"),
    ]


def test_stale_host_state_only_a_siblings_ledger_records_leaves_verify_healthy():
    manifest = _manifest([_anode("gpu-1")])
    live = _live(
        [_lnode("gpu-1")],
        tagged=["gpu-1"],
        lo=["192.168.105.10", "192.168.146.10"],
        siblings=[
            _binding(3, "192.168.108.0/24", "192.168.203.0/24", ledger=[LedgerEntry("lo-alias", "192.168.146.10")])
        ],
    )

    report = verify.build_verify_report(manifest, live, "linux")

    assert report.status == verify.VerifyStatus.HEALTHY


def test_a_rule_with_this_slots_bridge_and_a_siblings_cidr_is_stale(monkeypatch):
    monkeypatch.setenv("SIM_SLOT", "2")
    monkeypatch.setenv("LOCAL_DATA_BRIDGE", "br-hydraos-s2")
    manifest = _manifest([_anode("gpu-1")])
    live = _live(
        [_lnode("gpu-1")],
        tagged=["gpu-1"],
        lo=["192.168.105.10"],
        siblings=[_binding(0, "192.168.160.0/24", "192.168.230.0/24")],
        rules=[
            NatRule("forward-accept", "br-hydraos-s2", "192.168.230.0/24"),
            NatRule("forward-accept", "br-hydraos", "192.168.230.0/24"),
            NatRule("forward-accept", "br-hydraos-s2", "192.168.200.0/24"),
            NatRule("masquerade", None, "192.168.230.0/24"),
            NatRule("forward-related", "br-hydraos", None),
        ],
    )

    report = verify.build_verify_report(manifest, live, "linux")

    (stale,) = report.findings
    assert "br-hydraos-s2 192.168.230.0/24" in stale.detail
    assert "br-hydraos 192.168.230.0/24" not in stale.detail
    assert "192.168.200.0/24" not in stale.detail
    assert "MASQUERADE" not in stale.detail
    assert "related" not in stale.detail


def test_a_sibling_still_on_the_pre_rebrand_bridge_keeps_its_rules():
    manifest = _manifest([_anode("gpu-1")])
    live = _live(
        [_lnode("gpu-1")],
        tagged=["gpu-1"],
        siblings=[_binding(3, "192.168.163.0/24", "192.168.233.0/24")],
        rules=[
            NatRule("forward-accept", "br-brokkr-s3", "192.168.233.0/24"),
            NatRule("forward-related", "br-brokkr-s3", None),
            NatRule("forward-accept", "br-brokkr-s9", "172.30.0.0/24"),
            NatRule("forward-related", "br-brokkr-s9", None),
        ],
    )

    (stale,) = verify.build_verify_report(manifest, live, "linux").findings

    assert "br-brokkr-s3" not in stale.detail
    assert "br-brokkr-s9 172.30.0.0/24" in stale.detail
    assert "related br-brokkr-s9" in stale.detail


def test_a_masquerade_and_a_related_rule_outside_every_binding_are_stale():
    manifest = _manifest([_anode("gpu-1")])
    live = _live(
        [_lnode("gpu-1")],
        tagged=["gpu-1"],
        rules=[
            NatRule("forward-accept", "br-hydraos-s9", "172.30.0.0/24"),
            NatRule("masquerade", None, "172.30.0.0/24"),
            NatRule("forward-related", "br-hydraos-s9", None),
        ],
    )

    (stale,) = verify.build_verify_report(manifest, live, "linux").findings

    assert "MASQUERADE 172.30.0.0/24" in stale.detail
    assert "related br-hydraos-s9" in stale.detail


def test_a_ledgered_masquerade_without_its_forward_accept_is_stale():
    manifest = _manifest([_anode("gpu-1")])
    live = _live(
        [_lnode("gpu-1")],
        tagged=["gpu-1"],
        rules=[NatRule("masquerade", None, "192.168.245.0/24")],
        ledger=[LedgerEntry("bridge-nat", "192.168.245.0/24", "br-hydraos")],
    )

    (stale,) = verify.build_verify_report(manifest, live, "linux").findings

    assert stale.healable
    assert "MASQUERADE 192.168.245.0/24" in stale.detail


def test_a_masquerade_no_sim_rule_or_ledger_pairs_is_not_sim_state():
    manifest = _manifest([_anode("gpu-1")])
    live = _live(
        [_lnode("gpu-1")],
        tagged=["gpu-1"],
        rules=[
            NatRule("masquerade", None, "192.168.122.0/24"),
            NatRule("forward-accept", "br-operator", "192.168.122.0/24"),
        ],
    )

    report = verify.build_verify_report(manifest, live, "linux")

    assert report.status == verify.VerifyStatus.HEALTHY


@pytest.mark.parametrize(
    ("rules", "ledger", "pairs"),
    [
        (
            [NatRule("forward-accept", "br-hydraos", "172.30.0.0/24"), NatRule("masquerade", None, "172.30.0.0/24")],
            [],
            [("br-hydraos", "172.30.0.0/24")],
        ),
        ([NatRule("masquerade", None, "172.30.0.0/24")], [], [("br-hydraos", "172.30.0.0/24")]),
        (
            [NatRule("masquerade", None, "172.30.0.0/24")],
            [LedgerEntry("bridge-nat", "172.30.0.0/24", "br-hydraos-s2")],
            [("br-hydraos-s2", "172.30.0.0/24")],
        ),
        (
            [NatRule("forward-accept", "br-x", "172.30.0.0/24"), NatRule("masquerade", None, "172.30.0.0/24")],
            [LedgerEntry("bridge-nat", "172.30.0.0/24", "br-y")],
            [("br-x", "172.30.0.0/24"), ("br-y", "172.30.0.0/24")],
        ),
        ([NatRule("forward-related", "br-hydraos-s9", None)], [], []),
    ],
)
def test_nat_del_pairs_address_each_rule_once(rules, ledger, pairs):
    assert verify.nat_del_pairs(rules, ledger) == pairs


def test_a_refused_nat_list_reports_no_iptables_stale_state():
    manifest = _manifest([_anode("gpu-1")])
    live = _live([_lnode("gpu-1")], tagged=["gpu-1"], lo=["10.20.0.10"], rules=None)

    (stale,) = verify.build_verify_report(manifest, live, "linux").findings

    assert "10.20.0.10" in stale.detail
    assert "NAT" not in stale.detail


def test_human_output_keeps_the_apply_remedy_for_other_non_healable_kinds(monkeypatch):
    manifest = _manifest([_anode("gpu-1")])
    live = _live([_lnode("gpu-1")], tagged=["gpu-1", "ghost-9"])

    (line,) = _human_lines(monkeypatch, verify.build_verify_report(manifest, live, "linux"))

    assert line.startswith("ghost-9: orphan-domain — ")
    assert line.endswith(" (needs apply — not auto-healable)")


def test_human_output_adds_no_remedy_to_a_healable_finding(monkeypatch):
    manifest = _manifest([_anode("gpu-1")])
    live = _live([_lnode("gpu-1", domstate="shut off")], tagged=["gpu-1"])

    (line,) = _human_lines(monkeypatch, verify.build_verify_report(manifest, live, "linux"))

    assert line.startswith("gpu-1: domain-not-running — ")
    assert not line.endswith(")")


def test_loopback_and_applied_bindings_are_not_stale():
    manifest = _manifest([_anode("gpu-1")])
    live = _live(
        [_lnode("gpu-1")],
        tagged=["gpu-1"],
        lo=["127.0.0.1", "127.0.1.1", "192.168.105.10", "192.168.105.99"],
        routes=["192.168.105.0/24", "192.168.105.128/25"],
    )

    report = verify.build_verify_report(manifest, live, "linux")

    assert report.status == verify.VerifyStatus.HEALTHY


def test_a_stale_reject_route_alone_is_reported():
    manifest = _manifest([_anode("gpu-1")])
    live = _live([_lnode("gpu-1")], tagged=["gpu-1"], routes=["192.168.105.0/24", "10.20.0.0/24"])

    report = verify.build_verify_report(manifest, live, "linux")

    assert _kinds(report) == [verify.FindingKind.STALE_HOST_STATE]
    assert "10.20.0.0/24" in report.findings[0].detail


def test_a_sibling_stacks_aliases_and_routes_are_not_stale_host_state():
    manifest = _manifest([_anode("gpu-1")])
    live = _live(
        [_lnode("gpu-1")],
        tagged=["gpu-1"],
        lo=["192.168.105.10", "192.168.108.10"],
        routes=["192.168.105.0/24", "192.168.108.0/24", "192.168.203.0/24"],
        siblings=[_binding(3, "192.168.108.0/24", "192.168.203.0/24")],
    )

    report = verify.build_verify_report(manifest, live, "linux")

    assert report.status == verify.VerifyStatus.HEALTHY


def test_an_alias_outside_every_stacks_cidrs_is_still_stale_host_state():
    manifest = _manifest([_anode("gpu-1")])
    live = _live(
        [_lnode("gpu-1")],
        tagged=["gpu-1"],
        lo=["192.168.105.10", "192.168.108.10", "10.20.0.10"],
        routes=["192.168.108.0/24"],
        siblings=[_binding(3, "192.168.108.0/24", "192.168.203.0/24")],
    )

    report = verify.build_verify_report(manifest, live, "linux")

    assert _kinds(report) == [verify.FindingKind.STALE_HOST_STATE]
    assert "10.20.0.10" in report.findings[0].detail
    assert "192.168.108" not in report.findings[0].detail


def test_an_unreadable_stack_registry_reports_no_stale_host_state():
    manifest = _manifest([_anode("gpu-1")])
    live = _live([_lnode("gpu-1")], tagged=["gpu-1"], lo=["10.20.0.10"], routes=["10.20.0.0/24"], siblings=None)

    report = verify.build_verify_report(manifest, live, "linux")

    assert report.status == verify.VerifyStatus.HEALTHY


def _registry(monkeypatch, tmp_path, entries: dict[int, object], folder: str = "hydraos-local") -> Path:
    home = tmp_path / "home"
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("XDG_STATE_HOME", str(tmp_path / "state"))
    registry = tmp_path / "state" / folder / "stacks"
    registry.mkdir(parents=True)
    for slot, entry in entries.items():
        (registry / f"stack-{slot}.json").write_text(entry if isinstance(entry, str) else json.dumps(entry))
    return home


def _slot_manifest(home: Path, slot: int, network: dict) -> None:
    run_dir = home / ".local/share" / ("local" if slot == 0 else f"local-s{slot}") / "state/run"
    run_dir.mkdir(parents=True)
    manifest = AppliedManifest(digest="sha256:x", applied_at=1.0, source="/x", network=network, nodes=[])
    (run_dir / "fleet-applied.json").write_text(json.dumps(manifest.model_dump_wire()))


def test_sibling_bindings_come_from_each_siblings_manifest_else_its_slot_defaults(monkeypatch, tmp_path):
    home = _registry(
        monkeypatch,
        tmp_path,
        {0: {"slot": 0, "checkout": "/a"}, 3: {"slot": 3, "checkout": "/b"}, 5: {"slot": 5, "checkout": "/c"}},
    )
    _slot_manifest(home, 0, {"cidr": "10.0.0.0/24", "bmc_cidr": "10.1.0.0/24"})
    _slot_manifest(home, 3, {"cidr": "10.30.0.0/24", "bmc_cidr": "10.31.0.0/24"})
    (home / ".local/share/local-s3/state/run/host-state.json").write_text(
        json.dumps([{"kind": "lo-alias", "value": "10.9.0.10", "bridge": None}])
    )

    bindings = verify._sibling_stack_bindings(0)

    assert bindings == [
        verify.SlotBindings(
            3, "10.31.0.0/24", "10.30.0.0/24", "br-hydraos-s3", True, (LedgerEntry("lo-alias", "10.9.0.10"),)
        ),
        verify.SlotBindings(5, "192.168.110.0/24", "192.168.205.0/24", "br-hydraos-s5", False),
    ]


def test_slot_zero_keeps_the_unsuffixed_state_root_and_bridge(monkeypatch, tmp_path):
    monkeypatch.setenv("HOME", str(tmp_path))

    assert verify.slot_state_root(0) == tmp_path / ".local/share/local"
    assert verify.slot_state_root(4) == tmp_path / ".local/share/local-s4"
    assert verify._slot_bindings(0).bridge == "br-hydraos"


@pytest.mark.parametrize(
    "entry",
    ["{not json", {"checkout": "/b"}, {"slot": "3", "checkout": "/b"}, {"slot": True, "checkout": "/b"}],
)
def test_a_corrupt_registry_entry_makes_the_registry_unreadable(monkeypatch, tmp_path, entry):
    _registry(monkeypatch, tmp_path, {0: {"slot": 0, "checkout": "/a"}, 3: entry})

    assert verify._sibling_stack_bindings(0) is None


@pytest.mark.parametrize("folder", ["hydraos-local", "brokkr-local"])
def test_the_registry_is_read_from_the_only_state_folder_present(monkeypatch, tmp_path, folder):
    _registry(monkeypatch, tmp_path, {0: {"slot": 0, "checkout": "/a"}, 2: {"slot": 2, "checkout": "/b"}}, folder)

    assert sorted(verify._registered_slots() or []) == [0, 2]


def test_a_missing_registry_is_unreadable(monkeypatch, tmp_path):
    monkeypatch.setenv("XDG_STATE_HOME", str(tmp_path / "absent"))

    assert verify._sibling_stack_bindings(0) is None


def _stub_collect(monkeypatch, os_name: str, *, read_registry: bool = False) -> list[tuple]:
    reads: list[tuple] = []
    if not read_registry:
        monkeypatch.setattr(verify, "_sibling_stack_bindings", lambda slot: [])
    monkeypatch.setattr(verify, "nat_rules", lambda: reads.append(("nat-list",)) or None)
    monkeypatch.setattr(verify, "host_os", lambda: os_name)
    monkeypatch.setattr(verify, "lo_aliases", lambda: reads.append(("lo",)) or ["127.0.0.1", "192.168.105.10"])
    monkeypatch.setattr(verify, "reject_routes", lambda: ["10.20.0.0/24"])
    monkeypatch.setattr(verify, "_virsh_domstate", lambda name: "running")
    monkeypatch.setattr(verify, "ipmi_sim_running", lambda name: True)
    monkeypatch.setattr(verify, "sushy_running", lambda name: True)
    monkeypatch.setattr(verify, "_socket_vmnet_running", lambda name: True)
    monkeypatch.setattr(verify, "bootptab_section_present", lambda: True)
    monkeypatch.setattr(verify, "data_plane_bridge_present", lambda cidr: reads.append(("bridge", cidr)) or False)
    monkeypatch.setattr(verify, "data_plane_nat_present", lambda cidr: reads.append(("nat", cidr)) or None)
    monkeypatch.setattr(
        verify, "detached_data_plane_taps", lambda bridge, domains: reads.append(("taps", bridge, *domains)) or []
    )
    monkeypatch.setattr(fleet_mod, "hydraos_tagged_domains", lambda: ["gpu-1"])
    return reads


def test_collect_live_state_reads_loopback_once_and_the_reject_routes(monkeypatch):
    reads = _stub_collect(monkeypatch, "linux")

    live = verify.collect_live_state(_manifest([_anode("gpu-1"), _anode("gpu-2", bmc_ip="192.168.105.11", index=1)]))

    assert reads.count(("lo",)) == 1
    assert [n.lo_alias_present for n in live.nodes] == [True, False]
    assert live.lo_aliases == ["127.0.0.1", "192.168.105.10"]
    assert live.reject_routes == ["10.20.0.0/24"]


def test_collect_live_state_probes_the_linux_data_plane_bridge_and_nat(monkeypatch):
    reads = _stub_collect(monkeypatch, "linux")

    live = verify.collect_live_state(_manifest([_anode("gpu-1")]))

    assert ("bridge", "192.168.200.0/24") in reads
    assert ("nat", "192.168.200.0/24") in reads
    assert live.data_bridge_present is False
    assert live.data_bridge_nat_present is None


def test_collect_live_state_keeps_a_registered_siblings_bindings_out_of_stale_host_state(monkeypatch, tmp_path):
    _stub_collect(monkeypatch, "linux", read_registry=True)
    monkeypatch.setenv("SIM_SLOT", "2")
    _registry(monkeypatch, tmp_path, {2: {"slot": 2, "checkout": "/a"}, 4: {"slot": 4, "checkout": "/b"}})
    monkeypatch.setattr(verify, "lo_aliases", lambda: ["192.168.105.10", "192.168.109.10", "10.20.0.10"])
    monkeypatch.setattr(verify, "reject_routes", lambda: ["192.168.105.0/24", "192.168.109.0/24"])
    manifest = _manifest([_anode("gpu-1")])

    monkeypatch.setattr(
        verify,
        "nat_rules",
        lambda: [
            NatRule("forward-accept", "br-hydraos-s4", "192.168.204.0/24"),
            NatRule("forward-accept", "br-hydraos-s7", "192.168.207.0/24"),
        ],
    )
    manifest = _manifest([_anode("gpu-1")])

    report = verify.build_verify_report(manifest, verify.collect_live_state(manifest), "linux")

    (stale,) = [f for f in report.findings if f.kind == verify.FindingKind.STALE_HOST_STATE]
    assert "10.20.0.10" in stale.detail
    assert "192.168.109" not in stale.detail
    assert "br-hydraos-s7 192.168.207.0/24" in stale.detail
    assert "192.168.204" not in stale.detail


def test_collect_live_state_reads_the_nat_rules_and_this_slots_ledger(monkeypatch):
    reads = _stub_collect(monkeypatch, "linux")
    host_ledger.record(LedgerEntry("lo-alias", "192.168.145.10"))

    live = verify.collect_live_state(_manifest([_anode("gpu-1")]))

    assert ("nat-list",) in reads
    assert live.nat_rules is None
    assert live.ledger == [LedgerEntry("lo-alias", "192.168.145.10")]


def test_collect_live_state_records_one_virsh_error(monkeypatch):
    _stub_collect(monkeypatch, "linux")
    calls: list[str] = []

    def unusable(name):
        calls.append(name)
        raise verify.VirshUnusable("virsh: version LIBVIRT_PRIVATE_12.0.0 not found")

    monkeypatch.setattr(verify, "_virsh_domstate", unusable)

    live = verify.collect_live_state(_manifest([_anode("gpu-1"), _anode("gpu-2", bmc_ip="192.168.105.11", index=1)]))

    assert live.virsh_error == "virsh: version LIBVIRT_PRIVATE_12.0.0 not found"
    assert live.nodes == []
    assert calls == ["gpu-1"]


def test_collect_live_state_skips_the_data_plane_probes_on_macos(monkeypatch):
    reads = _stub_collect(monkeypatch, "macos")

    live = verify.collect_live_state(_manifest([_anode("gpu-1")]))

    assert not [r for r in reads if r[0] in ("bridge", "nat", "nat-list")]
    assert live.data_bridge_present is None
    assert live.data_bridge_nat_present is None


def test_missing_linux_data_plane_bridge_is_a_healable_fleet_finding():
    manifest = _manifest([_anode("gpu-1")])
    live = _live([_lnode("gpu-1")], tagged=["gpu-1"])
    live.data_bridge_present = False
    live.data_bridge_nat_present = True

    report = verify.build_verify_report(manifest, live, "linux")

    assert _kinds(report) == [verify.FindingKind.DATA_BRIDGE_MISSING]
    assert report.findings[0].node is None
    assert report.findings[0].healable is True


def test_missing_data_plane_nat_is_a_healable_fleet_finding():
    manifest = _manifest([_anode("gpu-1")])
    live = _live([_lnode("gpu-1")], tagged=["gpu-1"])
    live.data_bridge_present = True
    live.data_bridge_nat_present = False

    report = verify.build_verify_report(manifest, live, "linux")

    assert _kinds(report) == [verify.FindingKind.DATA_BRIDGE_NAT_MISSING]
    assert report.findings[0].healable is True
    assert "192.168.200.0/24" in report.findings[0].detail


def test_running_domain_with_a_masterless_data_plane_tap_is_a_healable_finding():
    manifest = _manifest([_anode("gpu-1")])
    live = _live([_lnode("gpu-1")], tagged=["gpu-1"])
    live.data_bridge_present = True
    live.data_bridge_nat_present = True
    live.detached_taps = ["vnet161"]

    report = verify.build_verify_report(manifest, live, "linux")

    assert _kinds(report) == [verify.FindingKind.DATA_BRIDGE_TAP_DETACHED]
    assert report.findings[0].node is None
    assert report.findings[0].healable is True
    assert "vnet161" in report.findings[0].detail


def test_collect_live_state_reads_the_taps_of_running_domains_only(monkeypatch):
    reads = _stub_collect(monkeypatch, "linux")
    monkeypatch.setattr(verify, "_virsh_domstate", lambda name: "shut off" if name == "gpu-2" else "running")

    live = verify.collect_live_state(_manifest([_anode("gpu-1"), _anode("gpu-2", bmc_ip="192.168.105.11", index=1)]))

    assert ("taps", "br-hydraos", "gpu-1") in reads
    assert live.detached_taps == []


def test_an_unknown_nat_state_is_not_a_finding():
    manifest = _manifest([_anode("gpu-1")])
    live = _live([_lnode("gpu-1")], tagged=["gpu-1"])
    live.data_bridge_present = True
    live.data_bridge_nat_present = None

    assert verify.build_verify_report(manifest, live, "linux").status == verify.VerifyStatus.HEALTHY


_NETSTAT = """Routing tables

Internet:
Destination        Gateway            Flags               Netif Expire
default            192.168.0.1        UGScg                 en0
127                127.0.0.1          UCS                   lo0
192.168.105        127.0.0.1          UGRSc                 lo0
10.20/16           127.0.0.1          UGRSc                 lo0
10.30.1.0/24       127.0.0.1          UGRSc                 lo0
"""


def _network_host(monkeypatch, os_name: str, stdout: str) -> list[tuple]:
    calls: list[tuple] = []
    monkeypatch.setattr(network_mod, "host_os", lambda: os_name)
    monkeypatch.setattr(network_mod, "run", lambda *a, **k: calls.append(a) or types.SimpleNamespace(stdout=stdout))
    return calls


def test_reject_routes_parse_bsd_netstat_abbreviations(monkeypatch):
    calls = _network_host(monkeypatch, "macos", _NETSTAT)

    assert network_mod.reject_routes() == ["192.168.105.0/24", "10.20.0.0/16", "10.30.1.0/24"]
    assert calls == [("netstat", "-rn", "-f", "inet")]


@pytest.mark.parametrize(
    ("stdout", "present"),
    [
        ("    inet 192.168.200.1/24 scope global br-hydraos\n", True),
        ("    inet 10.0.0.1/24 scope global br-hydraos\n", False),
        ("", False),
    ],
)
def test_data_plane_bridge_present_reads_the_gateway_on_the_bridge(monkeypatch, stdout, present):
    calls = _network_host(monkeypatch, "linux", stdout)

    assert network_mod.data_plane_bridge_present("192.168.200.0/24") is present
    assert calls == [("ip", "-4", "addr", "show", "dev", "br-hydraos")]


@pytest.mark.parametrize(("rc", "present"), [(0, True), (network_mod.NAT_CHECK_ABSENT, False), (1, None), (70, None)])
def test_data_plane_nat_present_maps_the_helper_exit_code(monkeypatch, rc, present):
    calls: list[tuple] = []
    monkeypatch.setattr(network_mod, "run", lambda *a, **k: calls.append(a) or types.SimpleNamespace(returncode=rc))

    assert network_mod.data_plane_nat_present("192.168.200.7/24") is present
    (call,) = calls
    assert call[:2] == ("sudo", "-n")
    assert call[-2:] == ("nat-check", "192.168.200.0/24")


_DOMIFLIST = {
    "gpu-1": """ Interface   Type     Source         Model    MAC
-----------------------------------------------------------------
 vnet161     bridge   br-hydraos-s2   virtio   52:54:00:da:00:01
 vnet170     bridge   virbr0         virtio   52:54:00:bc:00:01
""",
    "gpu-2": """ Interface   Type     Source         Model    MAC
-----------------------------------------------------------------
 vnet162     bridge   br-hydraos-s2   virtio   52:54:00:da:00:02
""",
    "gpu-3": """ Interface   Type     Source         Model    MAC
-----------------------------------------------------------------
 -           bridge   br-hydraos-s2   virtio   52:54:00:da:00:03
""",
}


def test_detached_taps_reads_domiflist_and_the_sys_master(monkeypatch, tmp_path):
    calls: list[tuple] = []
    monkeypatch.setattr(
        network_mod,
        "virsh",
        lambda *a, **k: calls.append(a) or types.SimpleNamespace(returncode=0, stdout=_DOMIFLIST[a[1]]),
    )
    (tmp_path / "br-hydraos-s2").mkdir()
    (tmp_path / "vnet161").mkdir()
    (tmp_path / "vnet162").mkdir()
    (tmp_path / "vnet162" / "master").symlink_to(tmp_path / "br-hydraos-s2")

    taps = network_mod.detached_data_plane_taps("br-hydraos-s2", ["gpu-1", "gpu-2", "gpu-3"], sys_net=tmp_path)

    assert taps == ["vnet161"]
    assert calls == [("domiflist", "gpu-1"), ("domiflist", "gpu-2"), ("domiflist", "gpu-3")]


def test_a_tap_enslaved_to_another_bridge_is_detached(monkeypatch, tmp_path):
    monkeypatch.setattr(
        network_mod, "virsh", lambda *a, **k: types.SimpleNamespace(returncode=0, stdout=_DOMIFLIST["gpu-2"])
    )
    (tmp_path / "br-other").mkdir()
    (tmp_path / "vnet162").mkdir()
    (tmp_path / "vnet162" / "master").symlink_to(tmp_path / "br-other")

    assert network_mod.detached_data_plane_taps("br-hydraos-s2", ["gpu-2"], sys_net=tmp_path) == ["vnet162"]


def test_a_tap_of_a_domain_started_on_the_pre_rebrand_bridge_is_detached(monkeypatch, tmp_path):
    domiflist = _DOMIFLIST["gpu-2"].replace("br-hydraos-s2", "br-brokkr-s2")
    monkeypatch.setattr(network_mod, "virsh", lambda *a, **k: types.SimpleNamespace(returncode=0, stdout=domiflist))
    (tmp_path / "vnet162").mkdir()

    assert network_mod.detached_data_plane_taps("br-hydraos-s2", ["gpu-2"], sys_net=tmp_path) == ["vnet162"]


_NAT_LIST = """-P POSTROUTING ACCEPT
-A POSTROUTING -s 192.168.200.0/24 ! -d 192.168.200.0/24 -j MASQUERADE
-A POSTROUTING -s 172.17.0.0/16 ! -o docker0 -j MASQUERADE
-A POSTROUTING -s 192.168.122.0/24 ! -d 192.168.122.0/24 -j LIBVIRT_PRT
-P FORWARD DROP
-A FORWARD -s 192.168.200.0/24 -i br-hydraos -j ACCEPT
-A FORWARD -i br-hydraos-s2 -s 192.168.202.0/24 -j ACCEPT
-A FORWARD -o br-hydraos -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
-A FORWARD -o docker0 -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
-A FORWARD -i virbr0 -s 192.168.122.0/24 -j ACCEPT
"""


def test_nat_rule_parse_keeps_only_bridge_nat_shapes():
    assert network_mod.parse_nat_rules(_NAT_LIST) == [
        NatRule("masquerade", None, "192.168.200.0/24"),
        NatRule("forward-accept", "br-hydraos", "192.168.200.0/24"),
        NatRule("forward-accept", "br-hydraos-s2", "192.168.202.0/24"),
        NatRule("forward-related", "br-hydraos", None),
    ]


@pytest.mark.parametrize(("rc", "rules"), [(0, 4), (1, None), (70, None)])
def test_nat_rules_reads_the_helpers_nat_list_under_sudo_n(monkeypatch, rc, rules):
    calls: list[tuple] = []
    monkeypatch.setattr(
        network_mod, "run", lambda *a, **k: calls.append(a) or types.SimpleNamespace(returncode=rc, stdout=_NAT_LIST)
    )

    got = network_mod.nat_rules()

    assert (None if got is None else len(got)) == rules
    (call,) = calls
    assert call[:2] == ("sudo", "-n")
    assert call[-1] == "nat-list"


def test_reject_routes_read_linux_unreachable_routes(monkeypatch):
    calls = _network_host(monkeypatch, "linux", "unreachable 192.168.105.0/24 \nunreachable 10.9.9.9 \n")

    assert network_mod.reject_routes() == ["192.168.105.0/24", "10.9.9.9/32"]
    assert calls == [("ip", "-4", "route", "show", "type", "unreachable")]


def test_summary_counts_ok_and_total_findings():
    manifest = _manifest(
        [
            _anode("gpu-1"),
            _anode("gpu-2", bmc_ip="192.168.105.11", index=1),
            _anode("gpu-3", bmc_ip="192.168.105.12", index=2),
        ]
    )
    live = _live(
        [
            _lnode("gpu-1"),
            _lnode("gpu-2", ipmi=False),
            _lnode("gpu-3", domstate="shut off", sushy=False),
        ],
        tagged=["gpu-1", "gpu-2", "gpu-3"],
    )

    report = verify.build_verify_report(manifest, live, "linux")

    assert report.summary.checked == 3
    assert report.summary.ok == 1
    assert report.summary.findings == 3
    assert report.status == verify.VerifyStatus.FINDINGS


def _fleet(dhcp: bool = False) -> Fleet:
    return Fleet.model_validate(
        {
            "network": {**_NETWORK, "dhcp": dhcp},
            "nodes": [
                {"name": "gpu-1", "ipmi_mac": "52:54:00:bc:00:01", "data_mac": "52:54:00:da:00:01"},
                {"name": "gpu-2", "ipmi_mac": "52:54:00:bc:00:02", "data_mac": "52:54:00:da:00:02"},
            ],
        }
    )


def _finding(kind, node, healable=True) -> verify.VerifyFinding:
    return verify.VerifyFinding(node=node, kind=kind, healable=healable, detail="x")


def _report(findings) -> verify.VerifyReport:
    return verify.VerifyReport(
        status=verify.VerifyStatus.FINDINGS,
        planes=verify.VerifyPlanes(vm=True, baremetal=False),
        findings=findings,
        summary=verify.VerifySummary(checked=2, ok=0, findings=len(findings)),
    )


def _no_drift(monkeypatch):
    diff = types.SimpleNamespace(nodes=types.SimpleNamespace(changed=[], added=[], removed=[]), in_sync=True)
    monkeypatch.setattr(verify.applied, "diff", lambda *a, **k: diff)


def test_heal_noop_when_nothing_healable(monkeypatch):
    called: list[str] = []
    monkeypatch.setattr(verify.applied, "diff", lambda *a, **k: called.append("diff"))
    monkeypatch.setattr(verify, "ensure_sudo_cached", lambda: called.append("sudo"))

    verify.heal_findings(
        _fleet(), object(), _report([_finding(verify.FindingKind.ORPHAN_DOMAIN, "ghost", False)]), "linux"
    )

    assert called == []


def test_heal_refuses_when_finding_node_has_drifted(monkeypatch):
    diff = types.SimpleNamespace(
        nodes=types.SimpleNamespace(changed=[types.SimpleNamespace(name="gpu-1")], added=[], removed=[]),
        in_sync=False,
    )
    monkeypatch.setattr(verify.applied, "diff", lambda *a, **k: diff)
    sudo_calls: list[bool] = []
    monkeypatch.setattr(verify, "ensure_sudo_cached", lambda: sudo_calls.append(True))

    with pytest.raises(SystemExit) as exc:
        verify.heal_findings(
            _fleet(), object(), _report([_finding(verify.FindingKind.IPMI_SIM_DOWN, "gpu-1")]), "linux"
        )

    assert "gpu-1" in str(exc.value)
    assert sudo_calls == []


def test_verify_heal_refuses_on_drift_in_the_source_topology_not_the_staged_one(monkeypatch, tmp_path):
    # the lab's saved config reaches the staged fleet.yml only on apply; heal must diff against it
    staged = _fleet()
    monkeypatch.setattr(fleet_mod, "load_fleet", lambda: staged)
    monkeypatch.setattr(fleet_mod.applied, "read", lambda: verify.applied.manifest(staged))
    monkeypatch.setattr(verify, "host_os", lambda: "linux")
    monkeypatch.setattr(
        verify,
        "collect_live_state",
        lambda m: _live([_lnode("gpu-1", ipmi=False), _lnode("gpu-2")], tagged=["gpu-1", "gpu-2"]),
    )
    repairs: list[str] = []
    monkeypatch.setattr(verify, "ensure_sudo_cached", lambda: repairs.append("sudo"))
    monkeypatch.setattr(verify, "start_ipmi_sim", lambda *a, **k: repairs.append("ipmi_sim"))
    source = tmp_path / "fleet.desired.yaml"
    source.write_text(
        yaml.safe_dump(
            {
                "network": {**_NETWORK, "dhcp": False},
                "nodes": [
                    {
                        "name": "gpu-1",
                        "ipmi_mac": "52:54:00:bc:00:01",
                        "data_mac": "52:54:00:da:00:01",
                        "memory_mb": 8192,
                    },
                    {"name": "gpu-2", "ipmi_mac": "52:54:00:bc:00:02", "data_mac": "52:54:00:da:00:02"},
                ],
            }
        )
    )

    with pytest.raises(SystemExit) as exc:
        fleet_mod.cmd_verify(argparse.Namespace(heal=True, json=False, probe_budget_seconds=1.0, source=str(source)))

    assert "refusing to heal ['gpu-1']" in str(exc.value)
    assert repairs == []


def test_heal_refuses_fleet_wide_repairs_on_network_only_drift(monkeypatch):
    diff = types.SimpleNamespace(nodes=types.SimpleNamespace(changed=[], added=[], removed=[]), in_sync=False)
    monkeypatch.setattr(verify.applied, "diff", lambda *a, **k: diff)
    sudo_calls: list[bool] = []
    monkeypatch.setattr(verify, "ensure_sudo_cached", lambda: sudo_calls.append(True))

    with pytest.raises(SystemExit) as exc:
        verify.heal_findings(
            _fleet(), object(), _report([_finding(verify.FindingKind.BOOTPTAB_MISSING, None)]), "macos"
        )

    assert "bootptab-missing" in str(exc.value)
    # the lab hands --source, so the drift may be in a saved config, not fleet.yml
    assert "the desired topology has drifted" in str(exc.value)
    assert sudo_calls == []


def _stale_host(monkeypatch, *, lo=(), routes=(), rules=None) -> list[tuple]:
    calls: list[tuple] = []
    monkeypatch.setattr(verify, "ensure_sudo_cached", lambda: None)
    monkeypatch.setattr(verify, "host_os", lambda: "linux")
    monkeypatch.setattr(verify, "lo_aliases", lambda: list(lo))
    monkeypatch.setattr(verify, "reject_routes", lambda: list(routes))
    monkeypatch.setattr(verify, "nat_rules", lambda: rules)
    monkeypatch.setattr(verify, "_sibling_stack_bindings", lambda slot: [])
    monkeypatch.setattr(verify, "remove_lo_alias", lambda ip: calls.append(("lo-del", ip)))
    monkeypatch.setattr(verify, "remove_bmc_reject_route", lambda cidr: calls.append(("route-del", cidr)))
    monkeypatch.setattr(verify, "remove_bridge_nat", lambda b, c: calls.append(("nat-del", b, c)))
    return calls


def test_heal_removes_ledgered_stale_aliases_routes_and_nat_rules(monkeypatch):
    _no_drift(monkeypatch)
    calls = _stale_host(
        monkeypatch,
        lo=["192.168.105.10", "192.168.145.10", "10.20.0.10"],
        routes=["192.168.105.0/24", "192.168.145.0/24"],
        rules=[
            NatRule("forward-accept", "br-hydraos", "192.168.245.0/24"),
            NatRule("masquerade", None, "192.168.245.0/24"),
            NatRule("forward-accept", "br-hydraos-s9", "172.30.0.0/24"),
        ],
    )
    for entry in (
        LedgerEntry("lo-alias", "192.168.145.10"),
        LedgerEntry("bmc-route", "192.168.145.0/24"),
        LedgerEntry("bridge-nat", "192.168.245.0/24", "br-hydraos"),
    ):
        host_ledger.record(entry)
    report = _report([_finding(verify.FindingKind.STALE_HOST_STATE, None)])

    verify.heal_findings(_fleet(), _manifest([_anode("gpu-1")]), report, "linux")

    assert calls == [
        ("lo-del", "192.168.145.10"),
        ("route-del", "192.168.145.0/24"),
        ("nat-del", "br-hydraos", "192.168.245.0/24"),
    ]


def test_heal_removes_stale_state_after_the_node_repairs(monkeypatch):
    _no_drift(monkeypatch)
    calls = _stale_host(monkeypatch, lo=["192.168.145.10"])
    monkeypatch.setattr(verify, "add_lo_alias", lambda ip: calls.append(("lo-add", ip)))
    host_ledger.record(LedgerEntry("lo-alias", "192.168.145.10"))
    report = _report(
        [
            _finding(verify.FindingKind.STALE_HOST_STATE, None),
            _finding(verify.FindingKind.LO_ALIAS_MISSING, "gpu-1"),
        ]
    )

    verify.heal_findings(_fleet(), _manifest([_anode("gpu-1")]), report, "linux")

    assert calls == [("lo-add", "192.168.105.10"), ("lo-del", "192.168.145.10")]


def _unowned_residue_live() -> verify.LiveState:
    return _live([_lnode("gpu-1")], tagged=["gpu-1"], lo=["192.168.105.10", "10.20.0.10"])


def test_run_verify_heal_exits_zero_when_only_unowned_stale_host_state_remains(monkeypatch):
    lines: list[str] = []
    monkeypatch.setattr(verify, "host_os", lambda: "linux")
    monkeypatch.setattr(verify, "collect_live_state", lambda manifest: _unowned_residue_live())
    monkeypatch.setattr(verify.log, "warn", lines.append)
    manifest = _manifest([_anode("gpu-1")])

    assert verify.run_verify(_fleet(), manifest, heal=True) == 0
    assert any("stale-host-state" in line and "10.20.0.10" in line for line in lines)
    assert verify.run_verify(_fleet(), manifest) == 2


def test_run_verify_heal_exits_two_when_another_finding_remains(monkeypatch):
    monkeypatch.setattr(verify, "host_os", lambda: "linux")
    monkeypatch.setattr(
        verify,
        "collect_live_state",
        lambda manifest: _live([_lnode("gpu-1")], tagged=["gpu-1", "ghost-9"], lo=["192.168.105.10", "10.20.0.10"]),
    )

    assert verify.run_verify(_fleet(), _manifest([_anode("gpu-1")]), heal=True) == 2


def test_run_verify_heal_exits_two_when_a_no_manifest_finding_remains(monkeypatch):
    monkeypatch.setattr(verify, "host_os", lambda: "linux")

    assert verify.run_verify(None, None, heal=True) == 2


def test_heal_resumes_a_paused_domain_instead_of_starting_it(monkeypatch):
    _no_drift(monkeypatch)
    calls: list[tuple[str, ...]] = []
    monkeypatch.setattr(verify, "ensure_sudo_cached", lambda: None)
    monkeypatch.setattr(verify, "_virsh_domstate", lambda name: "paused")
    monkeypatch.setattr(verify, "virsh", lambda *a, **k: calls.append(a))

    verify.heal_findings(
        _fleet(), object(), _report([_finding(verify.FindingKind.DOMAIN_NOT_RUNNING, "gpu-1")]), "linux"
    )

    assert calls == [("resume", "gpu-1")]


def test_heal_does_not_start_a_dormant_node_that_is_shut_off(monkeypatch):
    _no_drift(monkeypatch)
    calls: list = []
    monkeypatch.setattr(verify, "ensure_sudo_cached", lambda: calls.append(("sudo",)))
    monkeypatch.setattr(verify, "virsh", lambda *a, **k: calls.append(("virsh", a)))
    monkeypatch.setattr(verify, "_virsh_domstate", lambda name: "shut off")
    manifest = _manifest([_anode("gpu-1"), _anode("gpu-2", bmc_ip="192.168.105.11", index=1, seed="none")])
    live = _live([_lnode("gpu-1"), _lnode("gpu-2", domstate="shut off")], tagged=["gpu-1", "gpu-2"])

    report = verify.build_verify_report(manifest, live, "linux")
    verify.heal_findings(_fleet(), manifest, report, "linux")

    assert report.status == verify.VerifyStatus.HEALTHY
    assert calls == []


def test_heal_maps_each_finding_to_its_repair(monkeypatch):
    _no_drift(monkeypatch)
    calls: list = []
    monkeypatch.setattr(verify, "ensure_sudo_cached", lambda: calls.append(("sudo",)))
    monkeypatch.setattr(verify, "add_lo_alias", lambda ip: calls.append(("lo", ip)))
    monkeypatch.setattr(verify, "start_ipmi_sim", lambda node, bmc, port: calls.append(("ipmi", node.name, bmc)))
    monkeypatch.setattr(verify, "start_sushy_emulator", lambda node, bmc: calls.append(("sushy", node.name, bmc)))
    monkeypatch.setattr(verify, "virsh", lambda *a, **k: calls.append(("virsh", a)))
    monkeypatch.setattr(verify, "_virsh_domstate", lambda name: "shut off")
    monkeypatch.setattr(verify, "start_socket_vmnet", lambda fleet: calls.append(("vmnet",)) or [])
    monkeypatch.setattr(verify, "write_bootptab", lambda fleet: calls.append(("bootptab",)))
    monkeypatch.setattr(verify, "_recover_orphaned_nics", lambda r: [])

    report = _report(
        [
            _finding(verify.FindingKind.DOMAIN_NOT_RUNNING, "gpu-1"),
            _finding(verify.FindingKind.IPMI_SIM_DOWN, "gpu-1"),
            _finding(verify.FindingKind.LO_ALIAS_MISSING, "gpu-1"),
            _finding(verify.FindingKind.SUSHY_DOWN, "gpu-2"),
            _finding(verify.FindingKind.ORPHAN_DOMAIN, "ghost", healable=False),
        ]
    )
    verify.heal_findings(_fleet(), object(), report, "linux")

    assert ("sudo",) in calls
    assert ("lo", "192.168.105.10") in calls
    assert ("ipmi", "gpu-1", "192.168.105.10") in calls
    assert ("sushy", "gpu-2", "192.168.105.11") in calls
    assert ("virsh", ("start", "gpu-1")) in calls
    assert ("bootptab",) not in calls
    assert ("vmnet",) not in calls
    assert calls.index(("lo", "192.168.105.10")) < calls.index(("ipmi", "gpu-1", "192.168.105.10"))
    assert not any(c[0] == "virsh" and c[1] == ("start", "ghost") for c in calls)


def test_heal_macos_restarts_vmnet_and_recovers_nics(monkeypatch):
    _no_drift(monkeypatch)
    calls: list = []
    monkeypatch.setattr(verify, "ensure_sudo_cached", lambda: None)
    monkeypatch.setattr(verify, "write_bootptab", lambda fleet: calls.append("bootptab"))
    monkeypatch.setattr(verify, "start_socket_vmnet", lambda fleet: calls.append("vmnet") or ["gpu-1"])
    monkeypatch.setattr(verify, "_recover_orphaned_nics", lambda r: calls.append(("recover", r)) or ["gpu-1"])
    monkeypatch.setattr(
        verify, "_redefine_and_restart", lambda fleet, node, idx: calls.append(("redefine", node.name, idx))
    )
    monkeypatch.setattr(verify, "add_lo_alias", lambda ip: calls.append(("lo", ip)))

    report = _report(
        [
            _finding(verify.FindingKind.BOOTPTAB_MISSING, None),
            _finding(verify.FindingKind.VMNET_SOCKET_MISSING, "gpu-1"),
        ]
    )
    verify.heal_findings(_fleet(), object(), report, "macos")

    assert "bootptab" in calls
    assert "vmnet" in calls
    assert ("recover", ["gpu-1"]) in calls
    assert ("redefine", "gpu-1", 0) in calls
    assert calls.index("bootptab") < calls.index("vmnet")


def test_heal_skips_virsh_when_domain_already_running_crg(monkeypatch):
    _no_drift(monkeypatch)
    calls: list = []
    monkeypatch.setattr(verify, "ensure_sudo_cached", lambda: None)
    monkeypatch.setattr(verify, "_virsh_domstate", lambda name: "running")
    monkeypatch.setattr(verify, "virsh", lambda *a, **k: calls.append(a))

    verify.heal_findings(
        _fleet(), object(), _report([_finding(verify.FindingKind.DOMAIN_NOT_RUNNING, "gpu-1")]), "linux"
    )

    assert calls == []


def test_heal_macos_grants_bpf_before_vmnet_when_dhcp_bugbot(monkeypatch):
    _no_drift(monkeypatch)
    calls: list = []
    monkeypatch.setattr(verify, "ensure_sudo_cached", lambda: None)
    monkeypatch.setattr(fleet_mod, "grant_bpf", lambda: calls.append("bpf"))
    monkeypatch.setattr(verify, "start_socket_vmnet", lambda fleet: calls.append("vmnet") or [])
    monkeypatch.setattr(verify, "_recover_orphaned_nics", lambda r: [])

    verify.heal_findings(
        _fleet(dhcp=True), object(), _report([_finding(verify.FindingKind.VMNET_SOCKET_MISSING, "gpu-1")]), "macos"
    )

    assert calls == ["bpf", "vmnet"]


def test_heal_macos_skips_bpf_grant_when_dhcp_disabled_bugbot(monkeypatch):
    _no_drift(monkeypatch)
    calls: list = []
    monkeypatch.setattr(verify, "ensure_sudo_cached", lambda: None)
    monkeypatch.setattr(fleet_mod, "grant_bpf", lambda: calls.append("bpf"))
    monkeypatch.setattr(verify, "start_socket_vmnet", lambda fleet: calls.append("vmnet") or [])
    monkeypatch.setattr(verify, "_recover_orphaned_nics", lambda r: [])

    verify.heal_findings(
        _fleet(dhcp=False), object(), _report([_finding(verify.FindingKind.VMNET_SOCKET_MISSING, "gpu-1")]), "macos"
    )

    assert calls == ["vmnet"]


def _bridge_heal(monkeypatch) -> list:
    _no_drift(monkeypatch)
    calls: list = []
    monkeypatch.setattr(verify, "ensure_sudo_cached", lambda: None)
    monkeypatch.setattr(verify, "ensure_data_plane_bridge", lambda fleet: calls.append(("bridge", fleet.network.cidr)))
    monkeypatch.setattr(verify, "add_lo_alias", lambda ip: calls.append(("lo", ip)))
    monkeypatch.setattr(verify, "detached_data_plane_taps", lambda bridge, domains: [])
    monkeypatch.setattr(verify, "attach_data_plane_tap", lambda bridge, tap: calls.append(("attach", bridge, tap)))
    return calls


def test_heal_reattaches_running_domain_taps_after_recreating_the_data_bridge(monkeypatch):
    calls = _bridge_heal(monkeypatch)
    monkeypatch.setattr(verify, "detached_data_plane_taps", lambda bridge, domains: ["vnet161"])

    report = _report(
        [
            _finding(verify.FindingKind.DATA_BRIDGE_MISSING, None),
            _finding(verify.FindingKind.LO_ALIAS_MISSING, "gpu-1"),
        ]
    )
    verify.heal_findings(_fleet(), object(), report, "linux")

    assert calls == [("bridge", "192.168.200.0/24"), ("attach", "br-hydraos", "vnet161"), ("lo", "192.168.105.10")]


def test_heal_reattaches_a_detached_tap_without_recreating_the_bridge(monkeypatch):
    calls = _bridge_heal(monkeypatch)
    monkeypatch.setattr(verify, "detached_data_plane_taps", lambda bridge, domains: ["vnet161"])

    verify.heal_findings(
        _fleet(), object(), _report([_finding(verify.FindingKind.DATA_BRIDGE_TAP_DETACHED, None)]), "linux"
    )

    assert calls == [("attach", "br-hydraos", "vnet161")]


def test_heal_restores_bridge_and_nat_with_one_ensure_before_node_repairs(monkeypatch):
    calls = _bridge_heal(monkeypatch)

    report = _report(
        [
            _finding(verify.FindingKind.DATA_BRIDGE_MISSING, None),
            _finding(verify.FindingKind.DATA_BRIDGE_NAT_MISSING, None),
            _finding(verify.FindingKind.LO_ALIAS_MISSING, "gpu-1"),
        ]
    )
    verify.heal_findings(_fleet(), object(), report, "linux")

    assert calls == [("bridge", "192.168.200.0/24"), ("lo", "192.168.105.10")]


def test_heal_restores_nat_alone_through_the_same_ensure(monkeypatch):
    calls = _bridge_heal(monkeypatch)

    verify.heal_findings(
        _fleet(), object(), _report([_finding(verify.FindingKind.DATA_BRIDGE_NAT_MISSING, None)]), "linux"
    )

    assert calls == [("bridge", "192.168.200.0/24")]


def test_heal_refuses_the_data_plane_bridge_on_network_only_drift(monkeypatch):
    diff = types.SimpleNamespace(nodes=types.SimpleNamespace(changed=[], added=[], removed=[]), in_sync=False)
    monkeypatch.setattr(verify.applied, "diff", lambda *a, **k: diff)
    monkeypatch.setattr(verify, "ensure_sudo_cached", lambda: pytest.fail("refusal precedes sudo"))

    with pytest.raises(SystemExit) as exc:
        verify.heal_findings(
            _fleet(), object(), _report([_finding(verify.FindingKind.DATA_BRIDGE_MISSING, None)]), "linux"
        )

    assert "data-bridge-missing" in str(exc.value)
