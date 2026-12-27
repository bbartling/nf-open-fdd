"use strict";
/**
 * Parquet history for the NF plugin's Node DuckDB engine (@duckdb/node-api).
 *
 * Open-FDD does not run a Python DuckDB process. This module is the on-disk store the hook
 * reads and writes through the warm in-process connection. Layout (openfdd.parquet.v1):
 *
 *   <root>/samples/point_id=<id>/date=<YYYY-MM-DD>/part-<batch>.parquet
 *   <root>/checkpoint.json    per raw point id: min_ms, max_ms, conv (the roles and unit conversion the stored values were
 *                             written with; a retag or a unit change makes the next run write the window again)
 *   <root>/layout.json        { format, layout_version }
 *   <root>/tmp/               DuckDB spill, capped (not the history)
 *
 * Hive columns are point_id and date (UTC). File columns: ts_ms, value, value_text, site_id,
 * equipment_id, role, kind (history|sensor|weather), unit, batch_id. A point id that is not a
 * safe path segment is stored as p-<sha256 32 hex>. Dedupe key is (kind, point_id, ts_ms);
 * the greatest batch_id wins. A run adds one file per point and day; once a day's folder holds MAX_PARTS files they are merged into
 * one, so the file count levels off. A load reads the files of its own points only. The window is read from Parquet ONCE per load into TEMP tables (openfdd_window, history,
 * weather, sensor_history); every rule and timeline query reads those tables, not the files (nf-open-fdd#6: as views,
 * each of ~170 queries per equipment re-read, de-duplicated and pivoted every Parquet file).
 * retentionDays 0 keeps every date; the default is 90.
 */

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { NO_TIMER } = require("./phase-timer");
const { alignHistory } = require("./history-dedup.js");

const FORMAT = "openfdd.parquet.v1";
const LAYOUT_VERSION = 1;
/** Files one point's day may hold before they are merged into one. */
const MAX_PARTS = 8;
const PARQUET_TABLES = new Set(["history", "weather", "sensor_history"]);

function sqlStr(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function pointIdFor(pointId) {
  const text = String(pointId);
  if (/^[A-Za-z0-9._:~-]{1,200}$/.test(text)) return text;
  return "p-" + crypto.createHash("sha256").update(text).digest("hex").slice(0, 32);
}

function utcDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function retentionOf(cfg) {
  if (cfg.retentionDays == null || cfg.retentionDays === "") return 90;
  const days = Number(cfg.retentionDays);
  if (!Number.isFinite(days) || days < 0) throw new Error("parquetRetentionDays must be a number >= 0 (0 keeps every date)");
  return days;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { return null; }
}

function writeJson(file, value) {
  const tmp = file + ".partial";
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

function checkpointPath(root) { return path.join(root, "checkpoint.json"); }

function loadCheckpoint(root) {
  const doc = readJson(checkpointPath(root));
  return doc && doc.points ? doc : { points: {} };
}

function saveCheckpoint(root, doc) { writeJson(checkpointPath(root), doc); }

const STALE_TMP_MS = 3600e3;   // no write takes an hour: anything older was left by a run that was killed

function removeStaleTmp(root, nowMs = Date.now()) {
  const dir = path.join(root, "tmp");
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (!/^(batch|merge)-/.test(name)) continue;
    const file = path.join(dir, name);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat && nowMs - stat.mtimeMs > STALE_TMP_MS) fs.rmSync(file, { recursive: true, force: true });
  }
}

function ensureLayout(root) {
  fs.mkdirSync(root, { recursive: true });
  removeStaleTmp(root);
  const file = path.join(root, "layout.json");
  if (!fs.existsSync(file)) writeJson(file, { format: FORMAT, layout_version: LAYOUT_VERSION });
}

function parquetFiles(root) {
  const out = [];
  const samples = path.join(root, "samples");
  if (!fs.existsSync(samples)) return out;
  for (const point of fs.readdirSync(samples)) {
    const pointDir = path.join(samples, point);
    if (!point.startsWith("point_id=") || !fs.statSync(pointDir).isDirectory()) continue;
    for (const date of fs.readdirSync(pointDir)) {
      const dateDir = path.join(pointDir, date);
      if (!date.startsWith("date=") || !fs.statSync(dateDir).isDirectory()) continue;
      for (const name of fs.readdirSync(dateDir)) {
        if (name.endsWith(".parquet")) out.push(path.join(dateDir, name));
      }
    }
  }
  return out;
}

/** First UTC date (YYYY-MM-DD) kept by a `days` retention at `nowMs` (epoch ms; the wall clock by default). */
function retentionCutoffDay(days, nowMs = Date.now()) {
  const cutoff = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now());
  cutoff.setUTCHours(0, 0, 0, 0);
  cutoff.setUTCDate(cutoff.getUTCDate() - days);
  return cutoff.toISOString().slice(0, 10);
}

function enforceRetention(root, days, nowMs = Date.now()) {
  if (!(days > 0)) return 0;
  const cutoffDay = retentionCutoffDay(days, nowMs);
  const samples = path.join(root, "samples");
  if (!fs.existsSync(samples)) return 0;
  let removed = 0;
  for (const point of fs.readdirSync(samples)) {
    const pointDir = path.join(samples, point);
    if (!point.startsWith("point_id=") || !fs.statSync(pointDir).isDirectory()) continue;
    for (const date of fs.readdirSync(pointDir)) {
      const dateDir = path.join(pointDir, date);
      if (!date.startsWith("date=") || !fs.statSync(dateDir).isDirectory()) continue;
      if (date.slice(5) < cutoffDay) {
        fs.rmSync(dateDir, { recursive: true, force: true });
        removed++;
      }
    }
    if (fs.existsSync(pointDir) && fs.readdirSync(pointDir).length === 0) fs.rmdirSync(pointDir);
  }
  if (removed) {
    const doc = loadCheckpoint(root);
    for (const id of Object.keys(doc.points)) {
      const hive = "point_id=" + pointIdFor(id);
      const dir = path.join(samples, hive);
      if (!fs.existsSync(dir)) delete doc.points[id];
    }
    saveCheckpoint(root, doc);
  }
  return removed;
}

const pruned = new Map();   // store -> the retention cutoff this process already applied
/** Retention walks the whole store. The cutoff moves once a day, so one walk a day is enough, not one per equipment. */
function pruneOnceADay(root, days, nowMs) {
  if (!(days > 0)) return 0;
  const cutoff = retentionCutoffDay(days, nowMs);
  if (pruned.get(root) === cutoff && fs.existsSync(path.join(root, "samples"))) return 0;
  const removed = enforceRetention(root, days, nowMs);
  pruned.set(root, cutoff);
  return removed;
}

function pushSample(out, rawId, ts, raw, siteId, equipmentId, role, kind, unit, keepNull) {
  // keepNull: a derived role the run found UNKNOWN at this timestamp is stored as an explicit NULL, so the newer row replaces a value an earlier run wrote
  if (raw === undefined || raw === null || (typeof raw === "number" && Number.isNaN(raw))) { if (!(keepNull && raw === null)) return; }
  const tsMs = Number(ts);
  if (!Number.isFinite(tsMs)) return;
  const text = typeof raw === "string";
  out.push({
    raw_id: String(rawId),
    point_id: pointIdFor(rawId),
    date: utcDate(tsMs),
    ts_ms: tsMs,
    value: text || raw === null ? null : Number(raw),
    value_text: text ? raw : null,
    site_id: siteId || "",
    equipment_id: equipmentId || "",
    role: String(role),
    kind,
    unit: unit || "",
  });
}

// roles the hook derives (not points): unknown is written as NULL, never left out (see pushSample)
const DERIVED_ROLES = new Set(["zone_satisfied_fraction"]);

function samplesFromInput(input) {
  const out = [];
  const ids = input.pointIds || {};
  const site = input.siteId || "";
  const textCols = new Set((input.historyColumns || []).filter((c) => c.type === "text").map((c) => c.name));
  const asStored = (role, raw) => (textCols.has(role) && raw != null && typeof raw !== "string" ? String(raw) : raw);
  for (const row of input.history || []) {
    const equipmentId = row.equipment_id || input.equipId || "";
    for (const [role, raw] of Object.entries(row)) {
      if (role === "equipment_id" || role === "ts" || role === "timestamp_utc") continue;
      pushSample(out, ids[role] || `${equipmentId}~${role}`, row.ts, asStored(role, raw), site, equipmentId, role, "history", "", DERIVED_ROLES.has(role));
    }
  }
  for (const row of input.weather || []) {
    for (const [role, raw] of Object.entries(row)) {
      if (role === "ts" || role === "timestamp_utc") continue;
      pushSample(out, ids[role] || `weather~${role}`, row.ts, raw, site, "", role, "weather", "");
    }
  }
  for (const row of input.sensorHistory || []) {
    if (!row.series_id) continue;
    pushSample(out, row.series_id, row.ts, row.value, site, row.equipment_id || input.equipId || "", row.sensor_role || "", "sensor", row.unit || "");
  }
  return out;
}

const LOCK_SILENT_MS = 60e3, LOCK_ALIVE_MS = 15 * 60e3, LOCK_BEAT_MS = 5e3, LOCK_POLL_MS = 100;

/** Start time of a running process (Linux), '' when it is gone: with the pid it names one process, also after the pid is used again. */
function processStart(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8"), fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return fields[0] === "Z" ? "" : fields[19];
  } catch { return ""; }
}
/** Which process table a pid belongs to: this machine or container. */
const processTable = () => { try { return `${os.hostname()}/${fs.readlinkSync("/proc/self/ns/pid")}`; } catch { return os.hostname(); } };

/** True once `file` has stayed the same for `ms` while this process watched it (`seen` remembers what it saw). It never compares
 *  clocks: the owner may be another machine whose clock is minutes off. */
function unchangedFor(file, seen, ms, text = "") {
  const sign = `${text} ${fs.statSync(file).mtimeMs}`, now = performance.now();
  if (seen.sign !== sign) Object.assign(seen, { sign, since: now });
  return now - seen.since > ms;
}

/**
 * The owner text of a lock whose owner is gone, else null. An owner on this machine is gone when its process is: a paused or busy
 * one keeps its lock (at most 15 minutes, for a run that was stopped inside a living process). Any other is gone when it has not
 * touched the lock for a minute.
 */
function abandonedLock(file, seen, silentMs) {
  try {
    const text = fs.readFileSync(file, "utf8"), [table, pid, start] = text.split(" ");
    if (start && table === processTable()) {
      return processStart(pid) !== start || Date.now() - fs.statSync(file).mtimeMs > LOCK_ALIVE_MS ? text : null;
    }
    return unchangedFor(file, seen, silentMs, text) ? text : null;
  } catch (e) { if (e.code === "ENOENT") return null; throw e; }
}

/** Remove an abandoned lock. Only the process that makes the claim file may, and it looks again: the lock may be another one by now. */
function removeAbandoned(file, owner, seen, seenClaim, silentMs) {
  const claim = `${file}.claim`;
  try { fs.writeFileSync(claim, "", { flag: "wx" }); } catch (e) {
    if (e.code !== "EEXIST") throw e;
    try { if (unchangedFor(claim, seenClaim, silentMs)) fs.rmSync(claim, { force: true }); } catch (gone) {   // its maker was killed right here
      if (gone.code !== "ENOENT") throw gone;
    }
    return;
  }
  try { if (abandonedLock(file, seen, silentMs) === owner) fs.rmSync(file, { force: true }); } finally { fs.rmSync(claim, { force: true }); }
}

/** One process at a time on a store: a file only one can create. It names its owner and is touched while it is held. */
async function withStoreLock(root, fn, silentMs = LOCK_SILENT_MS) {
  const seen = {}, seenClaim = {};
  const file = path.join(root, "store.lock"), start = processStart(process.pid);
  const mine = `${processTable()} ${process.pid} ${start} ${newBatchId()}`;
  fs.mkdirSync(root, { recursive: true });
  for (;;) {
    try { fs.writeFileSync(file, mine, { flag: "wx" }); break; } catch (e) { if (e.code !== "EEXIST") throw e; }
    const owner = abandonedLock(file, seen, silentMs);
    if (owner != null) removeAbandoned(file, owner, seen, seenClaim, silentMs);
    if (owner == null || fs.existsSync(file)) await new Promise((done) => { setTimeout(done, LOCK_POLL_MS); });
  }
  const beat = setInterval(() => { try { const now = new Date(); fs.utimesSync(file, now, now); } catch { /* the store was removed */ } }, LOCK_BEAT_MS);
  beat.unref();
  try { return await fn(); } finally {
    clearInterval(beat);
    if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === mine) fs.rmSync(file, { force: true });
  }
}

let writeChain = Promise.resolve();
function locked(root, work) {
  const fn = () => withStoreLock(root, work);
  const run = writeChain.then(fn, fn);
  writeChain = run.then(() => {}, () => {});
  return run;
}

const BATCH_COLUMNS = ["ts_ms", "value", "value_text", "site_id", "equipment_id", "role", "kind", "unit", "batch_id"];

async function insertBatch(conn, rows, batchId, parts) {
  await conn.run(`CREATE OR REPLACE TEMP TABLE openfdd_batch (part INTEGER, ts_ms DOUBLE, value DOUBLE, value_text VARCHAR,
    site_id VARCHAR, equipment_id VARCHAR, role VARCHAR, kind VARCHAR, unit VARCHAR, batch_id VARCHAR)`);
  const app = await conn.createAppender("openfdd_batch", "main", "temp");
  try {
    for (const r of rows) {
      app.appendInteger(parts.get(r.point_id + "\0" + r.date));
      app.appendDouble(r.ts_ms);
      if (r.value == null || Number.isNaN(r.value)) app.appendNull(); else app.appendDouble(r.value);
      if (r.value_text == null) app.appendNull(); else app.appendVarchar(r.value_text);
      for (const text of [r.site_id, r.equipment_id, r.role, r.kind, r.unit, batchId]) app.appendVarchar(text);
      app.endRow();
    }
    app.flushSync();
  } finally { app.closeSync(); }
}

const dayDir = (root, pointId, date) => path.join(root, "samples", `point_id=${pointId}`, `date=${date}`);
const partsOf = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith(".parquet")).map((n) => path.join(dir, n)) : []);
const fileList = (files) => `[${files.map(sqlStr).join(", ")}]`;
const newBatchId = () => `${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;

/** Merge the parts of one point's day into one file, newest batch first. A crash between the rename and the deletes leaves rows twice,
 *  with the same batch_id: they read as one. */
async function mergeParts(conn, root, dir, files) {
  const tmp = path.join(root, "tmp", `merge-${newBatchId()}.parquet`);
  await conn.run(`COPY (
    SELECT ts_ms, r.value AS value, r.value_text AS value_text, site_id, equipment_id, role, kind, r.unit AS unit, r.batch_id AS batch_id
    FROM (SELECT ts_ms, site_id, equipment_id, role, kind,
        arg_max(struct_pack(value := value, value_text := value_text, unit := unit, batch_id := batch_id), COALESCE(batch_id, '')) AS r
      FROM read_parquet(${fileList(files)}, union_by_name = true) GROUP BY ts_ms, site_id, equipment_id, role, kind) q
  ) TO ${sqlStr(tmp)} (FORMAT parquet, COMPRESSION zstd)`);
  fs.renameSync(tmp, path.join(dir, `part-${newBatchId()}.parquet`));
  for (const file of files) fs.rmSync(file, { force: true });
}

async function flushSamples(conn, root, rows, ph = NO_TIMER, conversions = {}) {
  if (!rows.length) return 0;
  const batchId = newBatchId();
  const parts = new Map();   // point and day -> number: the folder the one COPY below writes that file into
  for (const row of rows) {
    const key = row.point_id + "\0" + row.date;
    if (!parts.has(key)) parts.set(key, parts.size);
  }
  await ph.run("parquet.write.batch", () => insertBatch(conn, rows, batchId, parts), { detail: `${rows.length} rows` });
  const days = [...parts.keys()].map((key) => dayDir(root, ...key.split("\0")));
  const files = ph.begin("parquet.write.files", { detail: `${days.length} files` });
  const staged = path.join(root, "tmp", `batch-${batchId}`);
  try {
    fs.mkdirSync(path.join(root, "tmp"), { recursive: true });
    await conn.run(`COPY (SELECT part, CAST(ts_ms AS BIGINT) AS ts_ms, ${BATCH_COLUMNS.slice(1).join(", ")} FROM openfdd_batch)
      TO ${sqlStr(staged)} (FORMAT parquet, COMPRESSION zstd, PARTITION_BY (part))`);
    for (const folder of fs.readdirSync(staged)) {
      const dir = days[Number(folder.slice("part=".length))];
      fs.mkdirSync(dir, { recursive: true });
      fs.readdirSync(path.join(staged, folder)).forEach((name, i) => fs.renameSync(path.join(staged, folder, name), path.join(dir, `part-${batchId}-${i}.parquet`)));
    }
  } catch (e) { files.fail(e); throw e; } finally { fs.rmSync(staged, { recursive: true, force: true }); }
  files.end();
  await ph.run("parquet.merge", async () => {
    for (const dir of days) {
      const held = partsOf(dir);
      if (held.length >= MAX_PARTS) await mergeParts(conn, root, dir, held);
    }
  });
  ph.run("parquet.write.checkpoint", () => {
    const doc = loadCheckpoint(root);
    // values written with another conversion are not coverage of this one
    for (const [id, conv] of Object.entries(conversions)) if (doc.points[id] && doc.points[id].conv !== conv) delete doc.points[id];
    for (const row of rows) {
      const rec = doc.points[row.raw_id] || { min_ms: row.ts_ms, max_ms: row.ts_ms };
      rec.min_ms = Math.min(rec.min_ms, row.ts_ms);
      rec.max_ms = Math.max(rec.max_ms, row.ts_ms);
      if (conversions[row.raw_id]) rec.conv = conversions[row.raw_id];
      (rec.equips || (rec.equips = {}))[equipOf(row.site_id, row.equipment_id)] = 1;
      doc.points[row.raw_id] = rec;
    }
    saveCheckpoint(root, doc);
  });
  return rows.length;
}

/** A warm connection from an older build may still hold these names as TEMP VIEWs; a TABLE cannot replace a VIEW. */
const INPUT_TABLES = ["openfdd_window", "history", "weather", "sensor_history"];
async function dropOldInputViews(conn) {
  const names = INPUT_TABLES.map(sqlStr).join(", ");
  const r = await conn.runAndReadAll(`SELECT view_name FROM duckdb_views() WHERE temporary AND view_name IN (${names})`);
  for (const [name] of r.getRows()) await conn.run(`DROP VIEW IF EXISTS ${String(name)}`);
}

/** SQL predicate on (site_id, equipment_id). Two sites on one box may share an equipment id (both have AHU-1). A load
 *  with no site id keeps the old equipment-only key: samples written without a site carry site_id '' and stay readable. */
function equipKey(siteId, equipmentIds) {
  const eq = `equipment_id IN (${equipmentIds.map(sqlStr).join(", ")})`;
  return siteId ? `(site_id = ${sqlStr(siteId)} AND ${eq})` : eq;
}

/** The stored files of these raw point ids between two UTC dates. */
function filesOf(root, rawIds, d0, d1) {
  const out = [];
  for (const id of new Set(rawIds)) {
    const pointDir = path.join(root, "samples", `point_id=${pointIdFor(id)}`);
    if (!fs.existsSync(pointDir)) continue;
    for (const name of fs.readdirSync(pointDir)) {
      const date = name.slice("date=".length);
      if (name.startsWith("date=") && date >= d0 && date <= d1) out.push(...partsOf(path.join(pointDir, name)));
    }
  }
  return out;
}

/** Every point id this load may be stored under, or null when its bindings are unknown (then every file is read). */
function storedIds(input, cols, equipmentIds) {
  if (!input.pointIds) return null;
  const roles = (columns) => (columns || []).map((c) => c.name).filter((n) => n !== "equipment_id" && n !== "timestamp_utc");
  const bound = (role, owners) => (input.pointIds[role] ? [input.pointIds[role]] : owners.map((o) => `${o}~${role}`));
  return [
    ...roles(cols.history).flatMap((role) => bound(role, equipmentIds)),
    ...roles(cols.weather).flatMap((role) => bound(role, ["weather"])),
    ...(input.sensorSeries || []).map((s) => s.uuid),
    ...(input.sensorHistory || []).map((s) => s.series_id),
  ].filter(Boolean);
}

async function viewWindow(conn, root, fromMs, toMs, ph = NO_TIMER, equipmentIds = null, siteId = "", rawIds = null) {
  await dropOldInputViews(conn);
  const d0 = utcDate(fromMs);
  const d1 = utcDate(toMs > fromMs ? toMs - 1 : fromMs);
  const files = ph.run("parquet.list_files", () => (rawIds ? filesOf(root, rawIds, d0, d1) : parquetFiles(root)));
  if (!files.length) {
    await conn.run(`CREATE OR REPLACE TEMP TABLE openfdd_window AS
      SELECT * FROM (SELECT
        NULL::VARCHAR AS point_id, NULL::VARCHAR AS date, NULL::BIGINT AS ts_ms,
        NULL::DOUBLE AS value, NULL::VARCHAR AS value_text, NULL::VARCHAR AS site_id,
        NULL::VARCHAR AS equipment_id, NULL::VARCHAR AS role, NULL::VARCHAR AS kind,
        NULL::VARCHAR AS unit, NULL::VARCHAR AS batch_id) WHERE false`);
    return;
  }
  // only this load's equipment (plus weather): the table then holds one equipment's window, not the whole site's.
  // Weather rows (equipment '') key on site: with a site id, its own rows plus site-less ones (site_id '', the fallback
  // viewWeather uses only when the site has none); with no site id, every weather row, as before.
  const weatherKey = siteId ? `kind = 'weather' AND site_id IN (${sqlStr(siteId)}, '')` : "kind = 'weather'";
  const equipFilter = equipmentIds && equipmentIds.length
    ? ` AND (${weatherKey} OR ${equipKey(siteId, equipmentIds)})`
    : "";
  // The newest batch wins per (kind, site, equipment, point, role, ts). Equipment is part of the key: one point is stored once per
  // equipment that uses it (the feeding fan's status under every box), and each keeps its own copy. An arg_max aggregate on purpose, not row_number() OVER (...) = 1:
  // on DuckDB 2.0.1 that window over read_parquet silently dropped rows when the scan ran on several threads (core #1973),
  // and the engine runs uncapped. The struct keeps an explicit NULL value (a derived role found unknown) from losing to an
  // older row. COALESCE(batch_id, ''): arg_max ignores rows whose order key is NULL, so a key whose only row has no batch_id
  // would come back NULL; '' sorts below every real batch id (VARCHAR) and keeps its columns.
  await conn.run(`CREATE OR REPLACE TEMP TABLE openfdd_window AS
    SELECT point_id, r.date AS date, ts_ms, r.value AS value, r.value_text AS value_text, site_id,
      equipment_id, role, kind, r.unit AS unit, r.batch_id AS batch_id
    FROM (
      SELECT kind, site_id, equipment_id, point_id, role, ts_ms,
        arg_max(struct_pack(date := date, value := value, value_text := value_text,
          unit := unit, batch_id := batch_id), COALESCE(batch_id, '')) AS r
      FROM read_parquet(${fileList(files)}, hive_partitioning = true, hive_types_autocast = false, union_by_name = true)
      WHERE CAST(date AS VARCHAR) >= ${sqlStr(d0)} AND CAST(date AS VARCHAR) <= ${sqlStr(d1)}
        AND ts_ms >= ${Math.trunc(fromMs)} AND ts_ms < ${Math.trunc(toMs)}
      GROUP BY kind, site_id, equipment_id, point_id, role, ts_ms
    ) q
    WHERE true${equipFilter}`);
}

/**
 * SQL test that a stored row of `role` came from the point bound to it NOW. Earlier runs may have filled the role from
 * another point (a retag, or a release that binds differently); those samples stay in the files and must not be mixed in.
 * pointIds = this load's { role: raw point id }; a derived role is stored as `<equipment>~<role>`. null = no binding known.
 */
function boundRow(role, pointIds, owners) {
  if (!pointIds) return "";
  const ids = pointIds[role] ? [pointIds[role]] : owners.map((o) => `${o}~${role}`);
  return ids.length ? ` AND point_id IN (${ids.map((id) => sqlStr(pointIdFor(id))).join(", ")})` : "";
}

async function viewHistory(conn, columns, equipmentIds, quoteId, siteId = "", pointIds = null) {
  const roles = columns.filter((c) => c.name !== "equipment_id" && c.name !== "timestamp_utc");
  const aggs = roles.map((col) => {
    const src = col.type === "text" ? "value_text" : "value";
    return `max(CASE WHEN role = ${sqlStr(col.name)}${boundRow(col.name, pointIds, equipmentIds)} THEN ${src} END) AS ${quoteId(col.name)}`;
  });
  const where = equipmentIds.length
    ? `kind = 'history' AND ${equipKey(siteId, equipmentIds)}`
    : "kind = 'history' AND false";
  await conn.run(`CREATE OR REPLACE TEMP TABLE history AS
    SELECT equipment_id, CAST(to_timestamp(ts_ms / 1000.0) AS TIMESTAMPTZ) AS timestamp_utc${aggs.length ? ",\n" + aggs.join(",\n") : ""}
    FROM openfdd_window WHERE ${where}
    GROUP BY equipment_id, ts_ms`);
}

async function viewWeather(conn, columns, quoteId, siteId = "", pointIds = null) {
  const roles = columns.filter((c) => c.name !== "timestamp_utc").map((c) => c.name);
  const names = roles.length ? roles : [
    "outdoor_air_intake_temperature",
    "weather_service_air_temperature",
    "weather_service_air_dew_point_temperature",
  ];
  const aggs = names.map((name) => `max(CASE WHEN role = ${sqlStr(name)}${boundRow(name, pointIds, ["weather"])} THEN value END) AS ${quoteId(name)}`);
  // a site's own weather first; site-less rows (written when no site id was known) only when the site has none
  const where = siteId
    ? `kind = 'weather' AND (site_id = ${sqlStr(siteId)} OR (site_id = '' AND NOT EXISTS (
         SELECT 1 FROM openfdd_window WHERE kind = 'weather' AND site_id = ${sqlStr(siteId)})))`
    : "kind = 'weather'";
  await conn.run(`CREATE OR REPLACE TEMP TABLE weather AS
    SELECT CAST(to_timestamp(ts_ms / 1000.0) AS TIMESTAMPTZ) AS timestamp_utc, ${aggs.join(", ")}
    FROM openfdd_window WHERE ${where}
    GROUP BY ts_ms`);
}

async function viewSensor(conn, equipmentIds, siteId = "") {
  const where = equipmentIds.length
    ? `kind = 'sensor' AND ${equipKey(siteId, equipmentIds)}`
    : "kind = 'sensor' AND false";
  await conn.run(`CREATE OR REPLACE TEMP TABLE sensor_history AS
    SELECT equipment_id, point_id AS series_id, role AS sensor_role, unit,
           CAST(to_timestamp(ts_ms / 1000.0) AS TIMESTAMPTZ) AS timestamp_utc, value
    FROM openfdd_window WHERE ${where}`);
}

async function scratch(conn, api, name, spec, rows, helpers) {
  const { quoteId, cellValue, DUCK_TYPE } = helpers;
  await conn.run(`CREATE OR REPLACE TEMP TABLE ${quoteId(name)} (${spec.map((c) => `${quoteId(c.name)} ${DUCK_TYPE[c.type]}`).join(", ")})`);
  if (!rows.length) return;
  const app = await conn.createAppender(name, "main", "temp");
  try {
    for (const row of rows) {
      for (const col of spec) {
        const value = cellValue(row, col);
        if (value === null) app.appendNull();
        else if (col.type === "timestamp") app.appendTimestampTZ(new api.DuckDBTimestampTZValue(BigInt(Math.round(Number(value) * 1000))));
        else if (col.type === "text") app.appendVarchar(value);
        else app.appendDouble(value);
      }
      app.endRow();
    }
    app.flushSync();
  } finally { app.closeSync(); }
}

async function scalar(conn, sql) {
  const rows = (await conn.runAndReadAll(sql)).getRowObjectsJS();
  const value = rows[0] && Object.values(rows[0])[0];
  return typeof value === "bigint" ? Number(value) : Number(value || 0);
}

/**
 * Append this run's samples, then build the window views and the small scratch tables.
 * Returns history rows plus sensor rows visible in the window (0 when both are empty).
 */
async function loadWindow(conn, api, pack, input, cfg, helpers) {
  const ph = cfg.phase || NO_TIMER;   // optional phase timer from the fdd hook (diagnostics only)
  const root = String(cfg.parquetDir);
  const days = retentionOf(cfg);
  const samples = ph.run("parquet.samples", () => samplesFromInput(input));
  // the write lock is process-wide: a run that never releases it makes every later run wait here
  const wait = ph.begin("parquet.lock_wait", { always: true });   // the prime stall suspect: always name it
  const equipmentIds = [];
  const seenEquip = new Set();
  for (const row of input.history || []) {
    const id = row.equipment_id || input.equipId;
    if (id && !seenEquip.has(id)) { seenEquip.add(id); equipmentIds.push(String(id)); }
  }
  if (!equipmentIds.length && input.equipId) equipmentIds.push(String(input.equipId));
  const siteId = input.siteId ? String(input.siteId) : "";   // "" (no site known): equipment-only key, as before
  const cols = helpers.tableColumns(pack, input);
  const fromMs = Number(input.window && input.window.from);
  const toMs = Number(input.window && input.window.to);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) throw new Error("duckdb parquet load needs input.window {from, to} epoch ms");
  // the window is read under the same lock: a merge by another load must not delete a file between listing and reading it
  await ph.run("parquet.sync", () => locked(root, async () => {
    wait.end();
    ph.run("parquet.layout", () => ensureLayout(root));
    ph.run("parquet.prune", () => pruneOnceADay(root, days, cfg.nowMs), { detail: `${days} days` });
    await flushSamples(conn, root, samples, ph, input.conversions);
    await ph.run("parquet.view.window", () => viewWindow(conn, root, fromMs, toMs, ph, equipmentIds, siteId, storedIds(input, cols, equipmentIds)));
  }));
  await ph.run("parquet.view.history", () => viewHistory(conn, cols.history || [], equipmentIds, helpers.quoteId, siteId, input.pointIds));
  await ph.run("parquet.view.weather", () => viewWeather(conn, cols.weather || [], helpers.quoteId, siteId, input.pointIds));
  await ph.run("parquet.view.sensor", () => viewSensor(conn, equipmentIds, siteId));
  await ph.run("parquet.scratch", async () => {
    for (const [table, spec] of Object.entries(cols)) {
      if (PARQUET_TABLES.has(table)) continue;
      await scratch(conn, api, table, spec, input[helpers.TABLE_INPUT_KEY[table]] || [], helpers);
    }
  });
  await ph.run("parquet.align", () => alignHistory(pack, { run: (sql) => conn.run(sql), columns: cols.history }));
  const historyRows = await ph.run("parquet.count", () => scalar(conn, "SELECT count(*) FROM history"));
  const sensorRows = await scalar(conn, "SELECT count(*) FROM sensor_history");
  return historyRows + sensorRows;
}

/** Checkpoint key of the equipment a point was stored under ('' = the site's weather rows). */
const equipOf = (siteId, equipmentId) => `${siteId || ""}|${equipmentId || ""}`;

/**
 * What the store holds of each point, or null. With `equip` {siteId, equipId}: null too when the point was never stored under
 * that equipment. Another box's copy of a shared fan status is not this box's. A checkpoint written before 5.2.2 names no equipment
 * and counts until its point is written again.
 */
function coverage(root, pointIds, equip = null) {
  const points = loadCheckpoint(root).points;
  const out = {};
  for (const id of pointIds || []) {
    const rec = points[String(id)];
    const mine = !rec || !rec.equips || !equip || rec.equips[equipOf(equip.siteId, equip.equipId)] || rec.equips[equipOf(equip.siteId, "")];
    out[String(id)] = rec && mine ? { min_ms: Number(rec.min_ms), max_ms: Number(rec.max_ms), conv: rec.conv || "" } : null;
  }
  return out;
}

function epochMs(value) {
  if (value == null) return null;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value > 1e12 ? value : value * 1000;
  if (typeof value === "bigint") return Number(value) / 1000;
  if (typeof value === "object" && value.micros != null) return Number(value.micros) / 1000;
  const parsed = new Date(value).getTime();
  return Number.isNaN(parsed) ? null : parsed;
}

async function windowHistory(conn, equipmentId, duckRows) {
  const rows = duckRows(await conn.runAndReadAll(`SELECT * FROM history WHERE equipment_id = ${sqlStr(equipmentId)}`));
  return rows.map((row) => ({ ...row, ts: epochMs(row.timestamp_utc) }));
}

async function windowWeather(conn, duckRows) {
  const rows = duckRows(await conn.runAndReadAll("SELECT * FROM weather ORDER BY timestamp_utc"));
  return rows.map((row) => ({ ...row, ts: epochMs(row.timestamp_utc) }));
}

async function explain(conn, sql) {
  const reader = await conn.runAndReadAll("EXPLAIN " + (sql || "SELECT count(*) FROM history"));
  return reader.getRowObjectsJS().map((row) => Object.values(row).join(" ")).join("\n");
}

module.exports = { withStoreLock, samplesFromInput, loadWindow, coverage, windowHistory, windowWeather, explain, FORMAT, pointIdFor, parquetFiles, enforceRetention, retentionCutoffDay };
