"""scripts/take_core.py builds the plugin's copies from core's own files, never from a Normal Framework folder in core."""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import take_core  # noqa: E402


@pytest.fixture
def core(tmp_path):
    """Only the folders of the pinned core that copies are built from."""
    source = ROOT / ".core"
    if not source.is_dir():
        pytest.skip("run python scripts/fetch_core.py")
    dest = tmp_path / "core"
    dest.mkdir()
    for name in ("open_fdd/data", "open_fdd/nf", "sql", "roles", "examples/sparql_data", "tests/fixtures"):
        shutil.copytree(source / name, dest / name)
    shutil.copy(source / "VERSION", dest / "VERSION")
    return dest


def test_copies_come_from_neutral_core_files(core):
    assert take_core.problems(core) == []
    pinned = json.loads(take_core.PIN.read_text(encoding="utf-8"))["files"]
    assert {rel: take_core.digest(text) for rel, text in take_core.build(core).items()} == pinned


def test_a_changed_or_dropped_core_file_is_reported(core):
    (core / "sql/analytics/zone_comfort.sql").write_text("SELECT 1\n", encoding="utf-8")
    (core / "sql/analytics/meter_daily.sql").unlink()
    assert take_core.problems(core) == [
        "nf-app/rules/analytics/zone_comfort.sql differs from core",
        "nf-app/rules/analytics/meter_daily.sql is not in core any more",
    ]


def test_pin_check_passes_without_a_core_checkout():
    done = subprocess.run([sys.executable, str(ROOT / "scripts/check_core_pin.py")], capture_output=True, text=True)
    assert done.returncode == 0, done.stderr
