// A second fault run on one Parquet store gives what a fresh store gives: boxes keep the fan proof they borrow from their air
// handler, a box added later reads its own window, and polls that jitter around the 5 minute marks lose no hours.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const require = createRequire(import.meta.url);
const hook = require("../hooks/fdd.js");
const { createEngine, releaseDuckDb } = require("../hooks/lib/engines.js");
const { fetchHistory } = require("../hooks/lib/fdd-shared.js");
const pack = JSON.parse(readFileSync(new URL("../rules/pack-postgres.json", import.meta.url), "utf8"));

let unavailable = "";
try { await import("@duckdb/node-api"); } catch (e) { unavailable = `@duckdb/node-api not loadable here: ${e.message}`; }
const opts = { skip: unavailable || false };
after(async () => { await releaseDuckDb(); });

const STEP = pack.poll_seconds * 1e3;
const NOW = Date.parse("2026-11-09T15:02:00Z");
const BOXES = ["VAV-1", "VAV-2", "VAV-3"];
const equip = (id, attrs) => ({ uuid: `e-${id}`, name: id, pointType: "EQUIPMENT", attrs: { id, siteRef: "s", ...attrs } });
const point = (id, equipRef, markers, unit, cls) => ({ uuid: `u-${equipRef}-${id}`, name: id, layer: "default", pointType: "POINT",
  attrs: { siteRef: "s", equipRef, markers: "point,his," + markers, unit, ...(cls ? { class: cls } : {}) } });

/** One air handler with a fan status; each box moves 30 L/s against a minimum of 50, all day. */
function fakeHttp(boxes, jitterMs = () => 0) {
  const model = [{ uuid: "s", name: "s", pointType: "SITE", attrs: { id: "s", markers: "site" } }, equip("AHU-1", { markers: "equip,ahu" }),
    ...boxes.map((id) => equip(id, { markers: "equip,vav", airRef: "AHU-1" }))];
  const points = [point("FAN", "AHU-1", "discharge,fan,run,sensor", "", "discharge-run-sensor"),
    ...boxes.flatMap((id) => [point("FLOW", id, "discharge,air,flow,sensor", "L/s", "discharge-air-flow-sensor"), point("MIN", id, "discharge,min,air,flow,sp", "L/s")])];
  const value = (uuid) => (uuid.endsWith("FAN") ? 1 : uuid.endsWith("MIN") ? 50 : 30);
  return {
    async post(_p, body) {
      const list = body.layer === "model" ? model : points;
      return { data: { points: list, totalCount: String(list.length) } };
    },
    async get(p) {
      const q = new URLSearchParams(p.split("?")[1]);
      const from = Date.parse(q.get("from")), to = Date.parse(q.get("to"));
      const series = (uuid) => {
        const buckets = new Map();
        for (let t = Math.floor(from / STEP) * STEP - STEP; t <= to + STEP; t += STEP) {
          const at = t + jitterMs(uuid, t / STEP);
          if (at >= from && at < to) buckets.set(Math.floor(at / STEP) * STEP, value(uuid));
        }
        return { uuid, values: [...buckets].map(([t, v]) => ({ ts: new Date(t).toISOString(), double: v })) };
      };
      return { data: { data: q.getAll("uuids").map(series) } };
    },
  };
}

/** VAV-7 fault time per box, in percent of the time its fan ran (one 5 minute poll of a day is 0.35). */
async function faultPct(http, parquetDir, now) {
  const s = await hook.runFdd({ sdk: { http, logEvent() {} }, pack, createEngine, now, hasDuckdb: () => true,
    config: { engine: "duckdb", dryRun: true, windowHours: 24, parquetDir, retentionDays: 0 } });
  assert.equal(s.failure, null, JSON.stringify(s.failure));
  return Object.fromEntries(s.results.filter((r) => r.rule === "VAV-7").map((r) => [r.equip, r.value]));
}

async function inStore(fn) {
  const dirs = [];
  const store = () => { const d = mkdtempSync(join(tmpdir(), "openfdd-reruns-")); dirs.push(d); return d; };
  try { await fn(store); } finally {
    await releaseDuckDb();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  }
}

test("a second run on the same store equals a run on a fresh one, for every box on one air handler", opts, () => inStore(async (store) => {
  const http = fakeHttp(BOXES);
  const dir = store();
  const first = await faultPct(http, dir, NOW);
  assert.deepEqual(Object.keys(first).sort(), BOXES);
  for (const id of BOXES) assert.ok(first[id] > 98, `${id} is at fault all day: ${first[id]}`);
  for (const later of [3 * 60e3, 3600e3, 2 * 3600e3]) {
    assert.deepEqual(await faultPct(http, dir, NOW + later), await faultPct(http, store(), NOW + later), `${later / 60e3} minutes later`);
  }
}));

test("a box added after the first run reads the proof of its whole window", opts, () => inStore(async (store) => {
  const dir = store();
  await faultPct(fakeHttp(BOXES.slice(0, 2)), dir, NOW);
  assert.deepEqual(await faultPct(fakeHttp(BOXES), dir, NOW + 3600e3), await faultPct(fakeHttp(BOXES), store(), NOW + 3600e3));
}));

const partFiles = (dir) => readdirSync(join(dir, "samples"), { recursive: true }).filter((f) => String(f).endsWith(".parquet"));

test("small files are merged: after many runs the count levels off and the hours stay those of a fresh store", opts, () => inStore(async (store) => {
  const http = fakeHttp(BOXES);
  const dir = store();
  const counts = [];
  const runs = 20, every = 5 * 60e3;
  for (let i = 0; i < runs; i++) { await faultPct(http, dir, NOW + i * every); counts.push(partFiles(dir).length); }
  const days = new Set(partFiles(dir).map((f) => String(f).replace(/[/\\][^/\\]+$/, ""))).size;
  assert.ok(Math.max(...counts) < 8 * days, `at most 7 parts per point and day: ${counts} for ${days} days of points`);
  assert.deepEqual(readdirSync(join(dir, "tmp")), [], "nothing staged is left behind");
  const now = NOW + (runs - 1) * every;
  assert.deepEqual(await faultPct(http, dir, now), await faultPct(http, store(), now));
}));

test("a load reads the files of its own points only", opts, () => inStore(async (store) => {
  const dir = store();
  await faultPct(fakeHttp(BOXES), dir, NOW);
  // a file of a point no equipment here uses: reading it would fail the run
  const other = join(dir, "samples", "point_id=u-OTHER-FLOW", "date=2026-11-09");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "part-x.parquet"), "not a parquet file");
  const got = await faultPct(fakeHttp(BOXES), dir, NOW + 3600e3);
  assert.deepEqual(Object.keys(got).sort(), BOXES);
  for (const id of BOXES) assert.ok(got[id] > 98, id);
}));

test("what a killed run left in tmp is removed once it is an hour old, never a file in use", opts, () => inStore(async (store) => {
  const dir = store(), tmp = join(dir, "tmp");
  for (const name of ["batch-old", "batch-new"]) mkdirSync(join(tmp, name), { recursive: true });
  for (const name of ["merge-old.parquet", "merge-new.parquet"]) writeFileSync(join(tmp, name), "x");
  for (const name of ["batch-old", "merge-old.parquet"]) utimesSync(join(tmp, name), new Date(Date.now() - 2 * 3600e3), new Date(Date.now() - 2 * 3600e3));
  await faultPct(fakeHttp(BOXES), dir, NOW);
  assert.deepEqual(readdirSync(tmp).filter((n) => /-(old|new)/.test(n)).sort(), ["batch-new", "merge-new.parquet"]);
}));

test("two processes never hold one store at once, and a killed one's lock is taken over", async () => {
  const dir = mkdtempSync(join(tmpdir(), "openfdd-lock-"));
  try {
    writeFileSync(join(dir, "store.lock"), "killed");
    const code = `const fs = require("node:fs"), f = ${JSON.stringify(join(dir, "inside"))};
      const { withStoreLock } = require(${JSON.stringify(require.resolve("../hooks/lib/duckdb-parquet.js"))});
      (async () => { for (let i = 0; i < 10; i++) await withStoreLock(${JSON.stringify(dir)}, async () => {
        fs.writeFileSync(f, "x", { flag: "wx" });          // fails when another process is inside
        await new Promise((r) => setTimeout(r, 10)); fs.rmSync(f); }, 2000); })().catch((e) => { console.error(e); process.exit(1); });`;
    await Promise.all([1, 2, 3].map(() => promisify(execFile)(process.execPath, ["-e", code])));
    assert.deepEqual(readdirSync(dir), [], "no lock is left");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a lock belongs to a living process, however quiet, and to nobody once that process is gone", { skip: process.platform !== "linux" && "reads /proc" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "openfdd-lock-"));
  const lib = JSON.stringify(require.resolve("../hooks/lib/duckdb-parquet.js")), root = JSON.stringify(dir), file = join(dir, "store.lock");
  const { withStoreLock } = require("../hooks/lib/duckdb-parquet.js");
  const child = spawn(process.execPath, ["-e", `require(${lib}).withStoreLock(${root}, () => { console.log("in"); return new Promise((r) => setTimeout(r, 60e3)); })`]);
  try {
    await new Promise((r) => { child.stdout.once("data", r); });
    child.kill("SIGSTOP");
    const old = new Date(Date.now() - 5 * 60e3);
    utimesSync(file, old, old);                                       // paused for five minutes
    let inside = false;
    const waiting = withStoreLock(dir, async () => { inside = true; });
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(inside, false, "the paused owner still has the store");
    const from = Date.now();
    child.kill("SIGKILL");
    await waiting;
    assert.ok(Date.now() - from < 5000, "a killed owner is replaced at once, not after a minute");
    assert.deepEqual(readdirSync(dir), []);
  } finally { child.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); }
});

test("the clock of another machine does not matter: a lock that is still touched is never taken", async () => {
  const dir = mkdtempSync(join(tmpdir(), "openfdd-lock-")), file = join(dir, "store.lock");
  const { withStoreLock } = require("../hooks/lib/duckdb-parquet.js");
  try {
    for (const off of [-3600e3, 0, 3600e3]) {                          // the owner's clock is an hour behind, right, an hour ahead
      writeFileSync(file, `elsewhere ${off} 1 x`);
      const touch = () => { const t = new Date(Date.now() + off); utimesSync(file, t, t); };
      touch();
      const beat = setInterval(touch, 200);
      let inside = false;
      const waiting = withStoreLock(dir, async () => { inside = true; }, 1500);
      await new Promise((r) => setTimeout(r, 4000));
      assert.equal(inside, false, `clock ${off} ms off: the living owner keeps the store`);
      clearInterval(beat);
      const from = Date.now();
      await waiting;
      assert.ok(Date.now() - from < 4000, `clock ${off} ms off: a silent owner is replaced`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("many processes that find a dead lock at once: one owner at a time", async () => {
  const code = `const fs = require("node:fs"), dir = process.argv[1]; while (Date.now() < +process.argv[2]);
    require(${JSON.stringify(require.resolve("../hooks/lib/duckdb-parquet.js"))}).withStoreLock(dir, async () => {
      fs.writeFileSync(dir + "/inside", "x", { flag: "wx" }); await new Promise((r) => setTimeout(r, 40)); fs.rmSync(dir + "/inside");
    }, 1500).catch((e) => { console.error(e); process.exit(1); });`;
  for (let round = 0; round < 8; round++) {
    const dir = mkdtempSync(join(tmpdir(), "openfdd-lock-"));
    try {
      writeFileSync(join(dir, "store.lock"), "killed");
      const at = String(Date.now() + 500);
      await Promise.all([1, 2, 3, 4].map(() => promisify(execFile)(process.execPath, ["-e", code, dir, at])));
      assert.deepEqual(readdirSync(dir), []);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("polls that jitter a second around the bucket marks lose no hours, on the first run and the next", opts, () => inStore(async (store) => {
  const salt = (uuid) => [...uuid].reduce((a, c) => a * 31 + c.charCodeAt(0), 7) % 9973;
  const early = (uuid, n) => (((n + salt(uuid)) * 7919) % 101 < 45 ? -900 : 400);
  const dir = store();
  const steady = await faultPct(fakeHttp(BOXES), store(), NOW);
  for (const [now, name] of [[NOW, "first"], [NOW + 3600e3, "second"]]) {
    const got = await faultPct(fakeHttp(BOXES, early), dir, now);
    for (const id of BOXES) assert.ok(Math.abs(got[id] - steady[id]) <= 0.8, `${name} run, ${id}: ${got[id]} against ${steady[id]}`);
  }
}));

test("one empty bucket between two filled ones is held; a longer gap stays a gap", async () => {
  const at = (n) => n * STEP;
  const http = { async get() { return { data: { data: [{ uuid: "u", values: [0, 1, 3, 6, 7].map((n) => ({ ts: new Date(at(n)).toISOString(), double: 10 + n })) }] } }; } };
  const { u } = await fetchHistory(http, ["u"], 0, at(10), STEP / 1e3);
  assert.deepEqual([...u].sort((a, b) => a[0] - b[0]), [[at(0), 10], [at(1), 11], [at(2), 11], [at(3), 13], [at(6), 16], [at(7), 17]]);
});
