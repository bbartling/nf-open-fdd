// node --test nf-app/tests/core-version-upgrade.test.mjs — Timescale schema_version vs core_version (#30, #2122).
// Decision-table detail is in core-migration.test.mjs; these tests exercise createEngine's ensureTimescaleSchema gate.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ts = require("../hooks/lib/timescale.js");
const engines = require("../hooks/lib/engines.js");

const pack = { rules: {}, contract: { history: [] }, poll_seconds: 300 };

function scriptedClient({ shape = "modern", schema = ts.SCHEMA_VERSION, core = ts.CORE_VERSION, installFails = null } = {}) {
  const state = { schema, core, installs: 0 };
  const legacy = shape === "legacy" || shape === "mixed" ? 1 : 0;
  const modern = shape === "modern" || shape === "mixed" ? 1 : 0;
  return {
    state,
    async query(text) {
      const s = String(text);
      if (installFails && s.includes("CREATE TABLE IF NOT EXISTS fdd.point")) throw new Error(installFails);
      if (s.includes("CREATE TABLE IF NOT EXISTS fdd.point")) {
        state.installs += 1;
        state.core = ts.CORE_VERSION;
        return { rows: [] };
      }
      if (s.includes("to_regprocedure")) {
        return { rows: [{ fn: shape === "mixed" ? null : "fdd.core_migration_status()", conf: "openfdd.config", meta: core == null ? null : "fdd.schema_meta", point: "fdd.point", cfg: "fdd.rule_config" }] };
      }
      if (s.includes("fdd.core_migration_status()")) {
        return { rows: [{ schema_version: state.schema, core_version: state.core, point_legacy: legacy, point_modern: modern, config_legacy: 0, config_modern: modern ? 1 : 0, shape }] };
      }
      if (s.includes("to_regclass('openfdd.config')")) return { rows: [{ r: "openfdd.config" }] };
      if (s.includes("SELECT value FROM openfdd.config WHERE key = 'schema_version'")) return { rows: [{ value: state.schema }] };
      if (core != null && s.includes("FROM fdd.schema_meta")) return { rows: [{ core_version: state.core }] };
      if (s.includes("AS point_legacy")) return { rows: [{ point_legacy: legacy, point_modern: modern }] };
      if (s.includes("AS config_legacy")) return { rows: [{ config_legacy: 0, config_modern: modern ? 1 : 0 }] };
      if (s.includes("INSERT INTO openfdd.config")) {
        state.schema = ts.SCHEMA_VERSION;
        return { rows: [] };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

test("ts.CORE_VERSION is the core_version core.sql brings", async () => {
  const { readFileSync } = await import("node:fs");
  const sql = readFileSync(new URL("../timescale/core.sql", import.meta.url), "utf8");
  assert.match(sql, new RegExp(`core_version ${ts.CORE_VERSION}\\b`));
  assert.match(sql, new RegExp(`INSERT INTO fdd\\.schema_meta \\(id, core_version\\) VALUES \\(1, ${ts.CORE_VERSION}\\)`));
  assert.match(sql, /ON CONFLICT \(id\) DO UPDATE SET core_version = EXCLUDED\.core_version/);
});

test("coreVersion: 0 when fdd.schema_meta is missing, else the stored core_version", async () => {
  assert.equal(await ts.coreVersion(scriptedClient({ core: null })), 0);
  assert.equal(await ts.coreVersion(scriptedClient({ core: 4 })), 4);
  assert.equal(await ts.coreVersion(scriptedClient({ core: 5 })), 5);
});

test("schema_version 6 but no fdd.schema_meta: the engine applies core.sql once", async () => {
  const c = scriptedClient({ core: null, shape: "modern" });
  const eng = await engines.createEngine({ kind: "timescale", pack, client: c });
  assert.equal(eng.kind, "timescale");
  assert.equal(c.state.installs, 1);
  assert.equal(c.state.core, ts.CORE_VERSION);
});

test("schema_version 6 and core_version 5: no schema apply", async () => {
  const c = scriptedClient({ core: ts.CORE_VERSION, shape: "modern" });
  await engines.createEngine({ kind: "timescale", pack, client: c });
  assert.equal(c.state.installs, 0);
});

test("schema_version behind: install.sql runs", async () => {
  const c = scriptedClient({ schema: ts.SCHEMA_VERSION - 1, core: ts.CORE_VERSION, shape: "empty" });
  await engines.createEngine({ kind: "timescale", pack, client: c });
  assert.equal(c.state.installs, 1);
});

test("DDL failure during upgrade: clear error naming core.sql", async () => {
  const c = scriptedClient({ core: null, shape: "modern", installFails: "permission denied for schema fdd" });
  await assert.rejects(engines.createEngine({ kind: "timescale", pack, client: c }),
    /schema upgrade not applied \(permission denied for schema fdd\); run timescale\/core\.sql then timescale\/install\.sql as the installer role/);
});

test("mixed legacy/modern rows: refused before any DDL", async () => {
  const c = scriptedClient({ core: null, shape: "mixed" });
  await assert.rejects(engines.createEngine({ kind: "timescale", pack, client: c }), /mixed legacy and modern/);
  assert.equal(c.state.installs, 0);
});