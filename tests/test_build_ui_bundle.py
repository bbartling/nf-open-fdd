"""Standalone UI bundle build script (#43)."""
from __future__ import annotations

import hashlib
import importlib.util
import re
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
_spec = importlib.util.spec_from_file_location("build_ui_bundle", ROOT / "scripts/nf/build_ui_bundle.py")
mod = importlib.util.module_from_spec(_spec)
sys.modules["build_ui_bundle"] = mod
assert _spec.loader
_spec.loader.exec_module(mod)


def test_ui_bundle_check():
    assert mod.main(["--check"]) == 0


def test_pages_name_each_asset_by_its_content(tmp_path):
    zip_path, _sha = mod.build(tmp_path)
    with zipfile.ZipFile(zip_path) as z:
        page = z.read("index.html").decode()
        digest = hashlib.sha256(z.read("app.js")).hexdigest()[:10]
        assert f'src="app.js?v={digest}"' in page
        assert not re.search(r'(?:src|href)="[^":]+\.(?:js|css)"', page), "every local script and stylesheet is stamped"
