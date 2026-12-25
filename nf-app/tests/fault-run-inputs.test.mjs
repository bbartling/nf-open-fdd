// node --test nf-app/tests/fault-run-inputs.test.mjs
// What a fault run feeds its rules, end to end through hooks/lib/fdd-run.js on the real rule pack: on/off valves on 0-100
// roles, the choice between several matching points, equipment with no site, and samples left by an earlier binding.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const hook = require("../hooks/fdd.js");
const { releaseDuckDb } = require("../hooks/lib/engines.js");
const catalog = JSON.parse(readFileSync(new URL("../static/fdd-catalog.json", import.meta.url), "utf8"));
const pack = JSON.parse(readFileSync(new URL("../rules/pack-postgres.json", import.meta.url), "utf8"));

let unavailable = "";
try { await import("@duckdb/node-api"); } catch (e) { unavailable = e.message; }
const duck = { skip: unavailable ? `@duckdb/node-api not loadable: ${unavailable}` : false, timeout: 120000 };
after(() => releaseDuckDb());

const STEP = 300e3, NOW = Date.parse("2026-11-05T12:02:00Z");
const pt = (uuid, equip, markers, extra = {}) => ({ uuid, name: extra.name || uuid, layer: "default", pointType: "POINT",
  attrs: { siteRef: "site-a", equipRef: equip, markers: ["point", "his", ...markers].join(","), dis: extra.name || uuid, kind: "Number", ...extra } });
const equip = (id, markers, attrs = {}) => ({ uuid: `e-${id}-${attrs.siteRef || ""}`, name: id, pointType: "EQUIPMENT", attrs: { id, siteRef: "site-a", markers: `equip,${markers}`, ...attrs } });
const site = (id) => ({ uuid: `s-${id}`, name: id, pointType: "SITE", attrs: { id, markers: "site" } });

/** A read-only NF: the model, and a constant (or fn(ms)) for every point. */
function fakeNf(model, points, values) {
  return {
    async post(path, body) {
      if (path !== "/api/v1/point/query") throw new Error(`unexpected POST ${path}`);
      if (body.layer === "model") return { data: { points: model } };
      const want = body.structuredQuery?.field?.text;
      return { data: { points: points.filter((p) => !want || p.attrs.siteRef === want) } };
    },
    async get(path) {
      if (path.startsWith("/api/v1/platform/info")) return { data: { resources: [] } };
      if (!path.startsWith("/api/v1/point/data?")) return { data: {} };
      const uuids = [...path.matchAll(/uuids=([^&]+)/g)].map((m) => decodeURIComponent(m[1]));
      return { data: { data: uuids.map((uuid) => {
        const v = values[uuid], out = [];
        for (let t = NOW - 24 * 3600e3 - STEP; t < NOW; t += STEP) out.push({ ts: new Date(t).toISOString(), double: typeof v === "function" ? v(t) : v });
        return { uuid, values: out };
      }) } };
    },
  };
}
async function run(model, points, values, config = {}, extra = {}) {
  const logs = [], dir = config.parquetDir || mkdtempSync(join(tmpdir(), "openfdd-run-"));
  try {
    const summary = await hook.runFdd({ sdk: { http: fakeNf(model, points, values), logEvent: (m) => logs.push(m) },
      config: { engine: "duckdb", dryRun: true, weather: false, ...config, parquetDir: dir }, now: NOW, ...extra });
    return { summary, logs, result: (rule, id) => summary.results.find((r) => r.rule === rule && (!id || r.equip === id)) };
  } finally { if (!config.parquetDir) rmSync(dir, { recursive: true, force: true }); }
}

test("a Bool point on a 0-100 role: on is 100 %, for SQL (raised) as for the converted values", () => {
  const role = "heating_valve_position_command";
  const plan = (p) => hook.siPlan({ [role]: { uuid: "v", name: "v", ...p } }, catalog);
  for (const [p, on] of [[{ kind: "Bool", units: "" }, 1], [{ kind: "Bool", units: "%" }, 1], [{ kind: "Number", units: "ratio" }, 1], [{ kind: "Number", units: "%" }, 100]]) {
    const got = plan(p);
    assert.equal(got.convert[role](on), 100, JSON.stringify(p));
    assert.equal(got.convert[role](0), 0);
    assert.equal(got.raised.has(role), on === 1, "the Timescale engine multiplies exactly the same roles");
    assert.ok(got.percent.has(role));
  }
  assert.ok(plan({ kind: "Number", units: "" }).skipped.has(role), "no unit and not on/off: still never guessed");
});

test("heating and cooling valves both open: the same fault from Bool, ratio and percent points", duck, async () => {
  const hours = {};
  for (const [name, attrs, on] of [["percent", { unit: "%" }, 100], ["ratio", { unit: "ratio" }, 1], ["bool", { kind: "Bool" }, 1]]) {
    const { summary, result } = await run([site("site-a"), equip("AHU-1", "ahu")], [
      pt("htg", "AHU-1", ["heat", "valve", "cmd"], attrs), pt("clg", "AHU-1", ["cool", "valve", "cmd"], attrs),
      pt("fan", "AHU-1", ["discharge", "fan", "run", "sensor"], { kind: "Bool" })], { htg: on, clg: on, fan: 1 });
    assert.equal(summary.errors, 0);
    hours[name] = result("AHU-SIMUL")?.fault_hours;
  }
  assert.ok(hours.percent > 20, `percent valves fault (${hours.percent} h)`);
  assert.deepEqual(hours, { percent: hours.percent, ratio: hours.percent, bool: hours.percent });
});

const VAV = [site("site-a"), equip("AHU-1", "ahu"), equip("VAV-1", "vav", { airRef: "AHU-1" })];
const vavPoints = (...valves) => [pt("fan", "AHU-1", ["discharge", "fan", "run", "sensor"], { kind: "Bool" }),
  pt("oat", "VAV-1", ["outside", "air", "temp", "sensor"], { unit: "°C" }), ...valves];

test("the box's reheat valve wins over a radiant valve whose name sorts first", duck, async () => {
  const { result, logs } = await run(VAV, vavPoints(pt("rad", "VAV-1", ["heat", "valve", "cmd"], { unit: "%", name: "a radiant" }),
    pt("rh", "VAV-1", ["reheat", "cmd"], { unit: "%", name: "z reheat" })), { fan: 1, oat: 18, rad: 0, rh: 100 });
  assert.ok(result("VAV-6", "VAV-1").fault_hours > 20, "the open reheat valve is judged");
  assert.ok(logs.some((l) => /2 points fit role terminal_unit_heating_valve_position_command; using "z reheat", not "a radiant"/.test(l)), logs.join("\n"));
});

test("a matching point with no usable unit does not hide a good one", duck, async () => {
  const { result } = await run(VAV, vavPoints(pt("bad", "VAV-1", ["reheat", "cmd"], { name: "a no unit" }),
    pt("good", "VAV-1", ["reheat", "cmd"], { unit: "%", name: "b percent" })), { fan: 1, oat: 18, bad: 0, good: 100 });
  assert.ok(result("VAV-6", "VAV-1").fault_hours > 20);
});

test("samples an earlier binding stored for a role are not mixed into the new one", duck, async () => {
  const dir = mkdtempSync(join(tmpdir(), "openfdd-retag-"));
  try {
    const first = await run(VAV, vavPoints(pt("old", "VAV-1", ["reheat", "cmd"], { unit: "%" })), { fan: 1, oat: 18, old: 100 }, { parquetDir: dir });
    assert.ok(first.result("VAV-6", "VAV-1").fault_hours > 20);
    const second = await run(VAV, vavPoints(pt("new", "VAV-1", ["reheat", "cmd"], { unit: "%" })), { fan: 1, oat: 18, new: 0 }, { parquetDir: dir });
    assert.equal(second.result("VAV-6", "VAV-1").fault_hours, 0, "the point bound now is closed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a point whose unit is corrected is read again: stored values of the old conversion do not stay in the window", duck, async () => {
  const dir = mkdtempSync(join(tmpdir(), "openfdd-reunit-"));
  try {
    const valve = (unit) => vavPoints(pt("rh", "VAV-1", ["reheat", "cmd"], { unit }));
    const wrong = await run(VAV, valve("%"), { fan: 1, oat: 18, rh: 1 }, { parquetDir: dir });
    assert.equal(wrong.result("VAV-6", "VAV-1").fault_hours, 0, "1 % is closed");
    const right = await run(VAV, valve("ratio"), { fan: 1, oat: 18, rh: 1 }, { parquetDir: dir });
    assert.ok(right.result("VAV-6", "VAV-1").fault_hours > 20, "the same samples are 100 %");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("several sites: equipment with no siteRef is skipped with the reason, never a mix of two sites", duck, async () => {
  const at = (s, p) => ({ ...p, attrs: { ...p.attrs, siteRef: s } });
  const model = [site("site-a"), site("site-b"), { ...equip("VAV-1", "vav"), attrs: { id: "VAV-1", markers: "equip,vav" } }];
  const points = [at("site-a", pt("a-rh", "VAV-1", ["reheat", "cmd"], { unit: "%" })), at("site-b", pt("b-rh", "VAV-1", ["reheat", "cmd"], { unit: "%" })),
    at("site-a", pt("a-oat", "VAV-1", ["outside", "air", "temp", "sensor"], { unit: "°C" }))];
  const two = await run(model, points, { "a-rh": 100, "b-rh": 0, "a-oat": 18 });
  assert.deepEqual(two.summary.results, []);
  assert.deepEqual(two.summary.skipped.map((s) => [s.equip, s.kind]), [["VAV-1", "no-site"]]);
  assert.match(two.summary.skipped[0].detail, /no siteRef/);
  const one = await run([site("site-a"), model[2]], points.filter((p) => p.attrs.siteRef === "site-a"), { "a-rh": 100, "a-oat": 18 });
  assert.ok(!one.summary.skipped.some((s) => s.kind === "no-site"), "one site: nothing to confuse, as before");
});

test("equipment no equipment rule covers is named in the run", duck, async () => {
  const { summary, logs } = await run([site("site-a"), equip("CAV-1", "cav")], [pt("zn", "CAV-1", ["zone", "air", "temp", "sensor"], { unit: "°C" })], { zn: 21 });
  assert.deepEqual(summary.no_kind_rules, [{ site: "site-a", equip: "CAV-1", markers: "cav" }]);
  assert.ok(logs.some((l) => /CAV-1: only the sensor checks run; no rule is written for its equipment tags \(cav\)/.test(l)));
  assert.equal(pack.poll_seconds, 300);
});

test("DuckDB: the calendar saved on the Overview decides the occupied hours of the next run", duck, async () => {
  const tuning = require("../hooks/tuning.js"), { defaultCalendar } = require("../static/occupancy.js");
  const parquetDir = mkdtempSync(join(tmpdir(), "openfdd-run-"));
  const model = [site("site-a"), equip("VAV-1", "vav")], points = [pt("zt", "VAV-1", ["zone", "air", "temp", "sensor"], { unit: "°C" })];
  const save = async (thu, expected_revision) => {
    const calendar = defaultCalendar("UTC");
    for (const d of Object.keys(calendar.days)) calendar.days[d] = { occupied: false, start: "00:00", end: "01:00" };
    calendar.days.thu = thu;
    const answer = await tuning.handle({ sdk: { logEvent() {} }, config: { engine: "duckdb", parquetDir },
      args: { action: "save", site: "site-a", rule_id: "OCC-CALENDAR", expected_revision, overrides: { version: 1, calendar } } });
    assert.ok(answer.ok, answer.error);
  };
  try {
    // NOW is Thursday 2026-11-05 12:02 UTC; the zone is at 30 °C all day
    await save({ occupied: true, start: "02:00", end: "08:00" }, 0);
    const open = await run(model, points, { zt: 30 }, { parquetDir });
    assert.ok(open.logs.some((l) => /occupancy_status synthesized from calendar .*rev 1/.test(l)), open.logs.join("\n"));
    const hours = open.result("VAV-1", "VAV-1").fault_hours;
    assert.ok(Math.abs(hours - 6) < 0.3, `six occupied hours, got ${hours}`);
    await save({ occupied: true, start: "02:00", end: "04:00" }, 1);
    const shorter = (await run(model, points, { zt: 30 }, { parquetDir })).result("VAV-1", "VAV-1").fault_hours;
    assert.ok(Math.abs(shorter - 2) < 0.3, `two occupied hours, got ${shorter}`);
  } finally { rmSync(parquetDir, { recursive: true, force: true }); }
});
