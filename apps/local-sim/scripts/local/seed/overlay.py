from __future__ import annotations

import json
import uuid
from pathlib import Path

from local.config import get_settings
from local.derived import LOCAL_NS

ACTIVE_OVERLAY = Path("scenario/active-overlay.json")
_API_VERSION = "hydraos.scenario/v1"
_API_VERSIONS = (_API_VERSION, "brokkr.scenario/v1")
_LAYER_NAMES = ["preset", "bundle"]


def seed_key(kind: str, zone_index: int | None, slug: str) -> str:
    return f"{kind}/{slug}" if zone_index is None else f"{kind}/{slug}@zone-{zone_index}"


def prefix_uuid(zone_id: str, slug: str) -> str:
    return str(uuid.uuid5(LOCAL_NS, f"prefix:{zone_id}:{slug}"))


def vrf_uuid(org_id: str) -> str:
    return str(uuid.uuid5(LOCAL_NS, f"vrf:{org_id}:default"))


def vlan_group_uuid(zone_id: str) -> str:
    return str(uuid.uuid5(LOCAL_NS, f"vlan-group:{zone_id}"))


def vlan_uuid(zone_id: str, slug: str) -> str:
    return str(uuid.uuid5(LOCAL_NS, f"vlan:{zone_id}:{slug}"))


def range_uuid(zone_id: str, slug: str) -> str:
    return str(uuid.uuid5(LOCAL_NS, f"ip-range:{zone_id}:{slug}"))


# python cannot import the contract's ActiveOverlayFileSchema, so this checks every field it reads
def active_overlay_layers(doc: object, path: Path) -> list[dict]:
    if not isinstance(doc, dict) or doc.get("apiVersion") not in _API_VERSIONS or doc.get("kind") != "ActiveOverlay":
        raise ValueError(f"{path}: not a {_API_VERSION} ActiveOverlay file")
    layers = doc.get("layers")
    shaped = isinstance(layers, list) and all(isinstance(layer, dict) and "overlay" in layer for layer in layers)
    if not shaped or [layer.get("name") for layer in layers] != _LAYER_NAMES:
        raise ValueError(f"{path}: 'layers' must be exactly the preset and bundle layers, in that order")
    return layers


def removed_seed_keys() -> frozenset[str]:
    path = get_settings().state.root / ACTIVE_OVERLAY
    if not path.exists():
        return frozenset()
    removed: set[str] = set()
    for layer in active_overlay_layers(json.loads(path.read_text()), path):
        overlay = layer["overlay"]
        if overlay is None:
            continue
        compiled = isinstance(overlay, dict) and overlay.get("kind") == "CompiledOverlay"
        remove = overlay.get("remove") if compiled else None
        if not isinstance(remove, list) or not all(isinstance(key, str) for key in remove):
            raise ValueError(f"{path}: layer {layer['name']!r} needs a CompiledOverlay whose 'remove' lists seed keys")
        removed.update(remove)
    return frozenset(removed)


def on_conflict(update_set: str, *, removed: bool) -> str:
    # a removed key is still inserted once, so rows that reference it keep their foreign keys
    # no conflict target (unlike sqlemit.emit_upsert): a live row that holds the natural key skips the insert too
    return "ON CONFLICT DO NOTHING;" if removed else f"ON CONFLICT (id) DO UPDATE SET\n{update_set};"
