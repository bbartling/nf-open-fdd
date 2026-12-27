"use strict";
/** Collapse duplicate (equipment_id, timestamp_utc) history rows at load (#1904). Twin: open_fdd.parity.history_dedup. */

const quoteId = (s) => '"' + String(s).replace(/"/g, '""') + '"';

function dedupSelectSql(columns, { source = "history", quote = quoteId } = {}) {
  const roles = columns.filter((c) => c.name !== "equipment_id" && c.name !== "timestamp_utc");
  const parts = [quote("equipment_id"), quote("timestamp_utc")];
  for (const col of roles) {
    const name = quote(col.name);
    parts.push(`max(${name}) AS ${name}`);
  }
  return `SELECT ${parts.join(", ")}\nFROM ${source}\nGROUP BY ${quote("equipment_id")}, ${quote("timestamp_utc")}`;
}

function dedupSensorSelectSql(columns, { source = "sensor_history", quote = quoteId } = {}) {
  const q = quote;
  return (
    `SELECT ${q("equipment_id")}, ${q("series_id")}, max(${q("sensor_role")}) AS ${q("sensor_role")}, ` +
    `max(${q("unit")}) AS ${q("unit")}, ${q("timestamp_utc")}, max(${q("value")}) AS ${q("value")}\n` +
    `FROM ${source}\nGROUP BY ${q("equipment_id")}, ${q("series_id")}, ${q("timestamp_utc")}`
  );
}

/** Swap temp ``history`` (and optionally ``sensor_history``) for deduped rows. DuckDB accepts CREATE OR REPLACE; Postgres does not. */
async function replaceHistoryDedup(conn, packColumns, { run, hasSensor = false, postgres = false }) {
  const histSpec = packColumns.history || [];
  if (histSpec.length) {
    const sql = dedupSelectSql(histSpec);
    if (postgres) {
      await run("DROP TABLE IF EXISTS pg_temp.history__dedup");
      await run(`CREATE TEMP TABLE history__dedup ON COMMIT PRESERVE ROWS AS ${sql}`);
      await run("DELETE FROM pg_temp.history");
      await run("INSERT INTO pg_temp.history SELECT * FROM pg_temp.history__dedup");
      await run("DROP TABLE IF EXISTS pg_temp.history__dedup");
    } else {
      await run(`CREATE OR REPLACE TEMP TABLE history AS ${sql}`);
    }
  }
  if (!hasSensor) return;
  const sensorSpec = packColumns.sensor_history || [];
  if (!sensorSpec.length) return;
  const sql = dedupSensorSelectSql(sensorSpec);
  if (postgres) {
    await run("DROP TABLE IF EXISTS pg_temp.sensor_history__dedup");
    await run(`CREATE TEMP TABLE sensor_history__dedup ON COMMIT PRESERVE ROWS AS ${sql}`);
    await run("DELETE FROM pg_temp.sensor_history");
    await run("INSERT INTO pg_temp.sensor_history SELECT * FROM pg_temp.sensor_history__dedup");
    await run("DROP TABLE IF EXISTS pg_temp.sensor_history__dedup");
  } else {
    await run(`CREATE OR REPLACE TEMP TABLE sensor_history AS ${sql}`);
  }
}

/**
 * Put every role of ``history`` on its equipment's own clock (#49, core ADR-019) with the SQL the core pack ships. Devices are
 * polled at their own instants: a VAV box never shares a timestamp with its air handler's run proof, nor with the weather.
 * Run after the duplicate collapse and after ``weather`` is built (the sidecar keeps its source times). Aligned history is unchanged.
 * ``columns``: the columns ``history`` really has. One that is not in the contract is no rule input and keeps its value.
 */
async function alignHistory(pack, { run, postgres = false, columns = pack.contract.history }) {
  const sql = pack.history_align_sql;
  if (!sql) throw new Error("the rule pack has no history_align_sql: install the core release this app pins");
  if (postgres) {
    await run("DROP TABLE IF EXISTS pg_temp.history__aligned");
    await run(`CREATE TEMP TABLE history__aligned ON COMMIT PRESERVE ROWS AS ${sql}`);
    const names = pack.contract.history.map((c) => quoteId(c.name)).join(", ");
    await run("DELETE FROM pg_temp.history");
    await run(`INSERT INTO pg_temp.history (${names}) SELECT ${names} FROM pg_temp.history__aligned`);
    await run("DROP TABLE IF EXISTS pg_temp.history__aligned");
  } else {
    const known = new Set(pack.contract.history.map((c) => c.name));
    const extra = columns.filter((c) => !known.has(c.name)).map((c) => `, h.${quoteId(c.name)}`).join("");
    const aligned = extra
      ? `SELECT a.*${extra} FROM (${sql}) a JOIN history h ON h.equipment_id = a.equipment_id AND h.timestamp_utc = a.timestamp_utc`
      : sql;
    await run(`CREATE OR REPLACE TEMP TABLE history AS ${aligned}`);
  }
}

module.exports = { dedupSelectSql, dedupSensorSelectSql, replaceHistoryDedup, alignHistory, quoteId };
