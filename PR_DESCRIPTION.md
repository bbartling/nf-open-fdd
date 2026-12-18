## Summary

Re-pin this plugin to open-fdd **v5.1.2** (`27a28df276cd3cdd1c5a5cd5b3dc1a59c627bfe5`, branch `release/5.1.2`). The app version stays **5.1.0**. The pin follows #27, #29, and #36: `scripts/fetch_core.py` checks out the commit, generated files are copied at the same paths, `scripts/check_core_pin.py --write` records hashes, and plugin hook/UI updates land when the core mirror requires them.

## Changes

- `core-pin.json`: core **5.1.2** at `27a28df2`, **112** pinned files (up from 63). New: eleven analytics SQL templates, thirty-six `rules/analytics/fragments/*.sql`, `open_fdd/data/analytics_fragments.json`, `open_fdd/data/runtime_defaults.json`.
- SQL pack still **92** rules; expanded SQL is unchanged on parity fixtures. Authored SQL and analytics use the 5.1.2 textbook fragment library.
- **Role limits v2:** `shared/role-limits.js` emits `__OFDD_SV_RANGE_LOW__` / `__OFDD_SV_RANGE_HIGH__` (and spike sentinels); legacy `SV_*_BANDS` templates fail loudly.
- **Analytics:** `hooks/lib/sql-analytics.js` expands templates via `analytics_fragments.json`; `app.json` lists every analytics `.sql` and fragment. Analytics DuckDB connections use `duckDbOptions` (no default `SET threads = 1`; opt-in `duckdbThreads` / `duckdbMemoryLimit` from the hook).
- `scripts/check_core_pin.py` includes `nf-app/rules/analytics/fragments/*`.

## Upstream issues (#37–#43)

None block 5.1.2 compatibility (mock NF fidelity, install-path docs, UI follow-ups, schedule editor, hook split, embed bundle). They remain backlog; not in scope for this repin.

## Test results

Python 3.12, Node 22.24.0. After `python3 -m pip install pytest pandas numpy pyyaml 'duckdb>=2.0.1' requests jsonschema pyoxigraph rdflib`:

| Command | Result |
| --- | --- |
| `(cd nf-app && npm ci && npm run typecheck)` | Pass |
| `python3 scripts/check_core_pin.py && python3 scripts/fetch_core.py && python3 scripts/check_core_pin.py --against .core` | Pass (112 files, `27a28df2`) |
| `OPENFDD_PYTHON=python3 node --test nf-app/tests/*.test.mjs` | Pass. **1251** passed, **0** failed, **2** skipped |
| `python3 -m pytest -q tests` | Pass. **405** passed |
| `node --test nf-app/timescale/test/bounds.test.mjs` | Pass 15/15 |
| `node scripts/nf/build_runtime_defaults.mjs --check`, `python3 scripts/nf/sync_shared.py --check`, `python3 scripts/nf/build_app_dist.py --check` | Pass |
| `(cd contract && npm ci && npm test)` | Pass (`all profiles passed`) |
| `npm audit --audit-level=high` (nf-app) | 0 vulnerabilities |

Not run here: disposable TimescaleDB integration (`nf-app/timescale/test/*.test.mjs`, needs Docker), ZAP baseline (needs Docker).