// The occupancy calendar on DuckDB: saved by the tuning hook in a file next to the history (hooks/lib/calendar-store.js), read by the
// schema hook (viewers with no login), the analytics hook and the fdd run.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const tuning = require("../hooks/tuning.js");
const schema = require("../hooks/schema.js");
const analytics = require("../hooks/analytics.js");
const { calendarStore, storeOf } = require("../hooks/lib/calendar-store.js");
const { loadRoleLimitOverrides } = require("../hooks/lib/fdd-engine-pick.js");
const O = require("../static/occupancy.js");

const sdk = { logEvent() {} };
const box = () => ({ parquetDir: fs.mkdtempSync(path.join(os.tmpdir(), "ofdd-cal-")), engine: "duckdb" });
const ask = (config, action, more = {}) => tuning.handle({ sdk, config, args: { action, rule_id: "OCC-CALENDAR", site: "S1", ...more } });
const doc = (end, more = {}) => ({ version: 1, calendar: { ...O.defaultCalendar("America/Chicago"), days: { ...O.defaultCalendar().days, mon: { occupied: true, start: "06:00", end } }, ...more } });

test("get, save, stale save, history, rollback and reset without a database", async () => {
  const config = box();
  const first = await ask(config, "get");
  assert.deepEqual([first.ok, first.source, first.bare_min_occ_hours_per_week], [true, "default", 58]);
  assert.deepEqual(fs.readdirSync(config.parquetDir), [], "a read writes nothing");
  const saved = await ask(config, "save", { expected_revision: 0, overrides: doc("12:00") });
  assert.deepEqual([saved.ok, saved.revision, saved.source], [true, 1, "saved"]);
  const stale = await ask(config, "save", { expected_revision: 0, overrides: doc("13:00") });
  assert.deepEqual([stale.ok, stale.code, stale.active_revision], [false, "revision_conflict", 1]);
  await ask(config, "save", { expected_revision: 1, overrides: doc("14:00") });
  const now = await ask(config, "get");
  assert.deepEqual([now.active.site.revision, now.calendar.days.mon.end], [2, "14:00"]);
  assert.deepEqual(now.history.map((h) => [h.revision, h.active]), [[2, true], [1, false]]);
  const back = await ask(config, "rollback", { revision: 1, expected_revision: 2 });
  assert.deepEqual([back.revision, back.calendar.days.mon.end], [3, "12:00"]);
  assert.equal((await ask(config, "reset", { expected_revision: 3 })).source, "default");
  assert.deepEqual(fs.readdirSync(config.parquetDir), ["calendars.json"], "no lock or partial file is left");
});

test("an invalid calendar is refused, other rules still need TimescaleDB", async () => {
  const config = box();
  const bad = doc("12:00"); bad.calendar.days.mon.end = "25:00";
  assert.equal((await ask(config, "save", { overrides: bad })).ok, false);
  assert.deepEqual(fs.readdirSync(config.parquetDir), []);
  const other = await tuning.handle({ sdk, config, args: { action: "get", rule_id: "VAV-1", site: "S1" } });
  assert.equal(other.ok, false);
  assert.match(other.error, /Timescale/);
});

test("two saves at once: one wins, the other is told, and sites do not overwrite each other", async () => {
  const store = calendarStore(box().parquetDir);
  const save = (siteId, parameters, expectedRevision) => store.appendRuleConfigRevision(null, { siteId, parameters, createdBy: "t", expectedRevision });
  const same = await Promise.allSettled([save("S1", { n: 1 }, 0), save("S1", { n: 2 }, 0)]);
  assert.deepEqual(same.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  await Promise.all(["__proto__", "constructor", "S2", "S3"].map((s) => save(s, { s }, 0)));
  assert.deepEqual((await store.activeRuleConfigs(null)).map((r) => r.site_id).sort(), ["S1", "S2", "S3", "__proto__", "constructor"].sort());
});

test("many saves waiting on a lock left by a dead process: every one is stored", async () => {
  const config = box(), lock = path.join(config.parquetDir, "calendars.json.lock");
  fs.writeFileSync(lock, "");
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  const answers = await Promise.all(Array.from({ length: 12 }, (_, i) => ask(config, "save", { site: `S${i}`, expected_revision: 0, overrides: doc("12:00") })));
  assert.deepEqual(answers.map((a) => a.ok), Array(12).fill(true));
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(path.join(config.parquetDir, "calendars.json"), "utf8")).sites).length, 12);
  assert.deepEqual(fs.readdirSync(config.parquetDir), ["calendars.json"], "no lock file is left");
});

test("a damaged file is reported and never overwritten", async () => {
  const config = box(), file = path.join(config.parquetDir, "calendars.json");
  for (const damaged of ['{"version":1,"sites":{"S2":', '{"version":1,"sites":[]}', '{"version":1,"sites":{"S2":null}}']) {
    fs.writeFileSync(file, damaged);
    const r = await ask(config, "save", { overrides: doc("12:00") });
    assert.equal(r.ok, false);
    assert.match(r.error, /cannot be read/);
    assert.equal(fs.readFileSync(file, "utf8"), damaged);
  }
});

test("a folder the app may not write says so in words", { skip: process.platform === "win32" ? "Windows does not make a folder read-only" : process.getuid?.() === 0 && "root may write anywhere" }, async () => {
  const config = box();
  fs.chmodSync(config.parquetDir, 0o555);
  const r = await ask(config, "save", { overrides: doc("12:00") });
  fs.chmodSync(config.parquetDir, 0o755);
  assert.match(r.error, /the folder of the DuckDB history is read-only for the app \(EACCES\)/);
});

test("the schedule option is the start until a calendar is saved", async () => {
  const config = { ...box(), schedule: JSON.stringify({ days: { sat: { occupied: false } } }) };
  const r = await ask(config, "get");
  assert.deepEqual([r.source, r.calendar.days.sat.occupied], ["option", false]);
  await ask(config, "save", { overrides: doc("12:00") });
  assert.equal((await ask(config, "get")).calendar.days.sat.occupied, true);
});

test("viewers with no login, the weekly analytics and the fdd run read the saved calendar", async () => {
  const config = box();
  await ask(config, "save", { overrides: doc("12:00", { zone_band: { lo_c: 20, hi_c: 24 } }) });
  const shown = await schema.handle({ sdk, config, loadDuckdb: () => ({}) });
  assert.equal(shown.settings.calendars.S1.days.mon.end, "12:00");
  assert.equal((await analytics.loadCalendars(config)).S1.days.mon.end, "12:00");
  const run = await loadRoleLimitOverrides({ engine: {}, pack: {}, log() {}, calendars: calendarStore(config.parquetDir) });
  assert.equal(run.occupancyCalendar("S1").calendar.days.mon.end, "12:00");
  assert.equal(run.occupancyCalendar("S2"), null);
  assert.deepEqual(run.zoneBand("S1"), { lo_c: 20, hi_c: 24, revision: 1, source: "occupancy_calendar" });
});

test("the file is used exactly when the fdd hook runs on DuckDB", () => {
  assert.equal(!!storeOf({ ...box(), timescale: { host: "h" } }), true);
  assert.equal(storeOf({ engine: "timescale" }), null);
  assert.equal(storeOf({ timescale: { host: "h" } }), null);
});
