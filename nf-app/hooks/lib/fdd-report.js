const FAN_BINDING_REASON = "no covered time: bind this unit's supply fan status or command (its run proof resolves only through the feeding equipment)";
function noFanBinding(r, proof, out, gateOn, contents = null) {
  if (contents && (contents.noProof || (r.required || []).some((role) => contents.silent.has(role) && !FILLED_ROLES.has(role)))) return false;    // a silent input is the cause
  if (!gateOn || !proof || !proof.found || proof.tier !== 'feeder') return false;
  if (out.status !== 'not-assessed' || out.coverage !== 0) return false;
  const roles = [...(r.required || []), ...(r.optional || [])];
  return roles.includes('supply_fan_operating_status') || roles.includes('supply_fan_command');
}
const FILLED_ROLES = new Set(['operating_status', 'occupancy_status', 'zone_satisfied_fraction']);   // from other points or a calendar
/**
 * What the loaded window holds of one equipment: which of these roles have any reading, which have none while it ran, and whether it
 * ever ran (`noProof`: nobody knows, the run proof itself sent nothing).
 * @param {{ exec: (sql: string) => Promise<any[]> }} engine @param {string} equipId @param {string[]} roles history columns
 * @returns {Promise<{ silent: Set<string>, silentRunning: Set<string>, off: boolean, noProof: boolean, brief: boolean }>}
 */
async function windowContents(engine, equipId, roles) {
  const mine = `FROM history WHERE equipment_id = '${String(equipId).replace(/'/g, "''")}'`;
  const weather = new Set(['outdoor_air_intake_temperature', 'weather_service_air_temperature', 'weather_service_air_dew_point_temperature']);
  const [row = {}] = await engine.exec(`SELECT MAX(operating_status) AS ran, AVG(CASE WHEN operating_status > 0.05 THEN 1.0 ELSE 0.0 END) AS share${roles.map((role, i) =>
    `, COUNT(CASE WHEN operating_status > 0.05 THEN "${role}" END) AS running_${i}`).join('')}${roles.map((role) => `, COUNT("${role}")${
    /^weather_/.test(role) && weather.has(role) ? ` + (SELECT COUNT("${role}") FROM weather)` : ''} AS "${role}"`).join('')} ${mine}`);
  return { silent: new Set(roles.filter((role) => !Number(row[role]))),
    silentRunning: new Set(roles.filter((role, i) => Number(row.ran) > 0.05 && Number(row[`running_${i}`]) === 0 && !(weather.has(role) && Number(row[role])))),
    off: row.ran != null && Number(row.ran) <= 0.05, noProof: row.ran == null, brief: Number(row.ran) > 0.05 && Number(row.share) < 0.05 };
}
/**
 * Why a rule has no result: the input that sent nothing (at all, or while the equipment ran), a silent run proof, the equipment being
 * off, or too little data at one time. `proof` names the point the run proof comes from, on a gated rule.
 */
function noCoveredTimeReason(rule, bound, { silent, silentRunning, off, noProof, brief }, proof = null) {
  const quiet = (names, from = silent) => names.filter((role) => from.has(role) && !FILLED_ROLES.has(role));
  const missing = [quiet(rule.required), quiet(rule.optional.filter((role) => /^weather_service_/.test(role))),
    quiet(rule.optional.filter((role) => bound[role]))];
  if (missing[0].length) return `no readings in the window from ${missing[0].join(', ')}`;
  if (noProof && proof) return `no readings in the window from ${proof.role}${proof.tier === 'feeder' ? ` of ${proof.equip}` : ''} (its run proof)`;
  if (off) return 'equipment off the whole window';
  const whileRunning = quiet(rule.required, silentRunning);
  if (whileRunning.length) return `no readings from ${whileRunning.join(', ')} while the equipment ran`;
  const names = missing.find((list) => list.length);
  if (names) return `no readings in the window from ${names.join(', ')}`;
  const optional = quiet(rule.optional.filter((role) => bound[role]), silentRunning);
  if (optional.length) return `no readings from ${optional.join(', ')} while the equipment ran`;
  return brief ? 'the equipment ran for less than 5 % of the window' : 'not enough data to judge, or an optional input it needs is not mapped';
}
function runProofGateOn(rule, ruleTpl, tunedHere) {
  if (!rule || rule.operating_status !== 'gated') return false;
  const rp = tunedHere && tunedHere.parameters && tunedHere.parameters.rule_params;
  const layers = rp && rp.overrides ? [rp.overrides.equip, rp.overrides.site] : [];
  for (const layer of layers) {
    if (!layer || typeof layer !== 'object') continue;
    const v = layer.require_run_proof !== undefined ? layer.require_run_proof : layer.require_operational_gate;
    if (v !== undefined && v !== null) return Number(v) >= 0.5;
  }
  const ctrl = (ruleTpl && ruleTpl.controls) || {};
  const shipped = ctrl.require_run_proof || ctrl.require_operational_gate;
  return shipped ? Number(shipped.default) >= 0.5 : true;
}
function modelProblemOf(model) {
  const r = model.read || { records: 0, total: null };
  const read = `${r.records} model records read${r.total != null ? ` of totalCount ${r.total}` : ''}`;
  const counts = `${model.sites.length} sites, ${model.equips.length} equipment, ${model.points.length} points`;
  if (!model.equips.length) {
    const had = model.results.size;
    return had
      ? `model incomplete: 0 equipment resolved from the model layer (${counts}; ${read}) although ${had} published results exist; `
        + 'the model layer was not read completely or its equipment records are gone'
      : `model empty: 0 equipment resolved from the model layer (${counts}; ${read}); model the site's equipment in NF (Haystack) first`;
  }
  if (!model.points.length) {
    return `model incomplete: ${model.equips.length} equipment but 0 points loaded (${counts}; ${read}); `
      + `${model.sites.length ? 'the per-site point query returned nothing' : 'no SITE record was found, so no points were queried'}`;
  }
  return null;
}

/** Always-logged run report: engine and window, input freshness, evaluated / written / skipped / stale with reasons. */
function runReport(s, windowHours) {
  const tally = (items, f) => Object.entries(items.reduce((a, x) => ({ ...a, [f(x)]: (a[f(x)] || 0) + 1 }), {}))
    .map(([k, n]) => `${k} x${n}`).join('; ') || 'none';
  const fr = s.source_freshness;
  const age = (m) => (m == null ? '' : ` (${m} min ago)`);
  const lines = [
    `open-fdd run: engine ${s.engine}, data window ${s.window.from} .. ${s.window.to} (${windowHours} h); `
    + `newest input sample in the ${s.engine} source ${fr.newest_sample || 'not read'}${age(fr.age_minutes)}, `
    + `NF latest value ${fr.nf_latest || 'none'}${age(fr.nf_latest_age_minutes)}`,
    `open-fdd counts: eligible ${s.eligible}, evaluated ${s.equips}, written ${s.written}, skipped ${s.skipped.length}, stale ${s.reported_stale ?? s.status.stale} (equipment ${s.status.stale}, sensor ${s.sensor_results.stale || 0}); `
    + `skipped by reason: ${tally(s.skipped, (x) => x.kind)}; stale by reason: ${Object.entries(s.stale_reasons).map(([k, n]) => `${k} x${n}`).join('; ') || 'none'}`,
  ];
  if (s.assumed_feeders) lines.push(`open-fdd run proof: ${s.assumed_feeders} VAVs use the site's only AHU (no airRef)`);
  if (s.airref_hint) lines.push(`open-fdd run proof: ${s.airref_hint}`);
  for (const x of s.skipped.slice(0, 20)) lines.push(`open-fdd skipped ${x.site ? `${x.site}/` : ''}${x.equip}: ${x.detail}`);
  if (s.skipped.length > 20) lines.push(`open-fdd skipped: ${s.skipped.length - 20} more equips (same format)`);
  if (s.failure) lines.push(`open-fdd FAILED: ${s.failure}`);
  return lines;
}

module.exports = { FAN_BINDING_REASON, noFanBinding, windowContents, noCoveredTimeReason, runProofGateOn, modelProblemOf, runReport };
