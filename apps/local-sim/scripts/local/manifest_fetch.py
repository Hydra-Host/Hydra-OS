"""Fetch an OS-layers manifest (release index or versioned manifest) as JSON to stdout — server-side
because the Cloudflare-fronted host blocks the default UA. ``--url-only`` prints the resolved URL only;
``--seed-info`` prints ``<url> <version> <env>``, the hub ``LayerBuild`` identity the sim seed checks.
Exits ``UNREACHABLE_EXIT`` when the asset host cannot be fetched, so the seed can tell that apart from a crash."""

from __future__ import annotations

import json
import sys
import urllib.request
from typing import Any

import yaml

from local.config import get_settings
from local.logger import log

# Cloudflare in front of the asset host 403s the default Python-urllib UA.
_USER_AGENT = "local-environment-seed/1.0"

UNREACHABLE_EXIT = 3


class ManifestUnreachableError(RuntimeError):
    pass


def _http_get_json(url: str) -> dict[str, Any]:
    if not url.lower().startswith(("https://", "http://")):
        raise ManifestUnreachableError(f"refused to fetch {url}: only http and https addresses are allowed")
    req = urllib.request.Request(url, headers={"User-Agent": _USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return yaml.safe_load(resp.read())
    except Exception as exc:
        raise ManifestUnreachableError(f"failed to fetch {url}: {exc}") from exc


def main(argv: list[str]) -> None:
    flags = {a for a in argv if a.startswith("--")}
    args = [a for a in argv if not a.startswith("--")]
    url = args[0] if args else get_settings().sim.os_layers_manifest_index_url
    resolved = url
    doc = _http_get_json(url)
    if "layers" not in doc:
        follow = doc.get("url")
        if not follow:
            raise SystemExit(f"{url} is neither a manifest ('layers') nor an index ('url')")
        resolved = follow
        doc = _http_get_json(follow)
    if "--seed-info" in flags:
        print(f"{resolved} {doc['version']} {doc['env']}")
    elif "--url-only" in flags:
        print(resolved)
    else:
        print(json.dumps(doc))


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except ManifestUnreachableError as exc:
        log.error(str(exc))
        sys.exit(UNREACHABLE_EXIT)
