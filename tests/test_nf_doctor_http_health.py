"""doctor --http-health: unauthenticated HTTP probes only (#39)."""

from __future__ import annotations

import pytest

from test_nf_app_install import make_manifest, sync


class ProbeConsole:
    def __init__(self, routes: dict[str, tuple[int, dict[str, str]]]):
        self.routes = routes

    def probe(self, path: str):
        return self.routes.get(path, (0, {}))


def test_http_health_passes_when_platform_and_static_answer(capsys, tmp_path):
    m = make_manifest(tmp_path)
    app_id = m["application"]["id"]
    target = f"/api/v1/apps/static/{app_id}/"
    c = ProbeConsole({
        "/api/v1/platform/info": (200, {}),
        "/": (301, {"Location": target}),
        target: (200, {}),
    })
    assert sync.cmd_doctor_http_health(c, m) == 0
    out = capsys.readouterr().out
    assert "[PASS] platform info:" in out
    assert "[PASS] app static:" in out
    assert "doctor (http-health): all checks passed" in out


def test_http_health_fails_on_unreachable(capsys, tmp_path):
    c = ProbeConsole({"/api/v1/platform/info": (0, {})})
    assert sync.cmd_doctor_http_health(c, make_manifest(tmp_path)) == 1
    assert "[FAIL] connectivity:" in capsys.readouterr().out


def test_env_problem_allows_missing_credentials_for_http_health():
    assert sync.env_problem({}, "env", http_health=True) is not None
    assert sync.env_problem({"NF_CONSOLE_URL": "https://nf.example"}, "env", http_health=True) is None