from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import local.config as cfg
import local.manifest_fetch as manifest_fetch
import pytest

_INDEX_URL = "https://assets.test/os-layers/releases/latest"
_MANIFEST_URL = "https://assets.test/os-layers/releases/7/manifest.json"
_MANIFEST = {"version": "7", "env": "dev", "layers": [{"name": "ubuntu-2404"}]}


@pytest.fixture
def index_url(monkeypatch):
    monkeypatch.setenv("SIM_OS_LAYERS_MANIFEST_INDEX_URL", _INDEX_URL)
    cfg.get_settings.cache_clear()
    return _INDEX_URL


def _stub_fetches(monkeypatch, docs):
    seen = []

    def fake(url):
        seen.append(url)
        return docs[url]

    monkeypatch.setattr(manifest_fetch, "_http_get_json", fake)
    return seen


def test_seed_info_prints_the_resolved_url_and_the_layer_build_identity(index_url, monkeypatch, capsys):
    seen = _stub_fetches(monkeypatch, {index_url: {"url": _MANIFEST_URL}, _MANIFEST_URL: _MANIFEST})
    manifest_fetch.main(["--seed-info"])
    assert capsys.readouterr().out == f"{_MANIFEST_URL} 7 dev\n"
    assert seen == [index_url, _MANIFEST_URL]


def test_seed_info_of_a_direct_manifest_url_fetches_it_once(monkeypatch, capsys):
    seen = _stub_fetches(monkeypatch, {_MANIFEST_URL: _MANIFEST})
    manifest_fetch.main(["--seed-info", _MANIFEST_URL])
    assert capsys.readouterr().out == f"{_MANIFEST_URL} 7 dev\n"
    assert seen == [_MANIFEST_URL]


def test_url_only_prints_the_resolved_manifest_url(index_url, monkeypatch, capsys):
    _stub_fetches(monkeypatch, {index_url: {"url": _MANIFEST_URL}, _MANIFEST_URL: _MANIFEST})
    manifest_fetch.main(["--url-only"])
    assert capsys.readouterr().out == f"{_MANIFEST_URL}\n"


def test_default_mode_prints_the_manifest_json(index_url, monkeypatch, capsys):
    _stub_fetches(monkeypatch, {index_url: _MANIFEST})
    manifest_fetch.main([])
    assert json.loads(capsys.readouterr().out) == _MANIFEST


def test_rejects_a_doc_that_is_neither_manifest_nor_index(index_url, monkeypatch):
    _stub_fetches(monkeypatch, {index_url: {"version": "7"}})
    with pytest.raises(SystemExit, match="neither a manifest"):
        manifest_fetch.main(["--seed-info"])


def test_http_get_json_sends_the_asset_host_user_agent(monkeypatch):
    sent = {}

    class _Resp:
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def read(self):
            return b'{"layers": []}'

    def fake_urlopen(req, timeout):
        sent["ua"] = req.get_header("User-agent")
        return _Resp()

    monkeypatch.setattr(manifest_fetch.urllib.request, "urlopen", fake_urlopen)
    assert manifest_fetch._http_get_json(_INDEX_URL) == {"layers": []}
    assert sent["ua"] == "local-environment-seed/1.0"


def test_http_get_json_wraps_transport_failure(monkeypatch):
    def boom(req, timeout):
        raise OSError("connection refused")

    monkeypatch.setattr(manifest_fetch.urllib.request, "urlopen", boom)
    with pytest.raises(manifest_fetch.ManifestUnreachableError, match="failed to fetch"):
        manifest_fetch._http_get_json(_INDEX_URL)


def test_unreachable_host_exits_with_the_code_the_seed_degrades_on():
    scripts = Path(manifest_fetch.__file__).resolve().parents[1]
    res = subprocess.run(
        [sys.executable, "-m", "local.manifest_fetch", "--seed-info", "http://127.0.0.1:9/manifest.json"],
        env={"PYTHONPATH": str(scripts), "PATH": "/usr/bin:/bin"},
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert res.returncode == manifest_fetch.UNREACHABLE_EXIT == 3
    assert res.stdout == ""


@pytest.mark.parametrize("url", ["file:///etc/hostname", "ftp://assets.test/manifest.json", "manifest.json"])
def test_refuses_an_index_that_names_another_scheme(index_url, monkeypatch, url):
    real = manifest_fetch._http_get_json
    monkeypatch.setattr(manifest_fetch, "_http_get_json", lambda u: {"url": url} if u == index_url else real(u))
    with pytest.raises(manifest_fetch.ManifestUnreachableError, match="only http and https"):
        manifest_fetch.main([])
