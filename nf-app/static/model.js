// GENERATED COPY of shared/static/model.js by scripts/nf/sync_shared.py: edit the source, then re-run the script.
// Haystack model for the Open-FDD pages (source: shared/static/model.js). Every tab renders from the object
// loadModel() returns — nothing site-specific lives in the UI code.
//
//   model layer   SITE / EQUIPMENT / DEVICE records (ids, siteRef, equipRef, markers)
//   default layer every point on each site (siteRef), merged tags + latestValue
//
// Needs nf.js (api, queryAll, field) loaded first.

// Markers every point carries; left out of display labels.
const GENERIC = new Set(["point", "his", "cur", "writable"]);
const has = (p, ...m) => m.every((x) => p.tags.includes(x));
const isTemp = (p) => has(p, "temp");
const isRH = (p) => has(p, "humidity");
const idOf = (r) => (r.attrs || {}).id || r.name;
const markersOf = (r) => ((r.attrs || {}).markers || "").split(",").filter(Boolean);
const ENTITY_TYPES = ["SITE", "EQUIPMENT", "DEVICE"];

/** Haystack ref text, without a leading @. */
function refId(v) {
  return String(v == null ? "" : v).trim().replace(/^@/, "");
}

function pointAttrs(p) {
  if (!p) return {};
  if (p.rec && p.rec.attrs) return p.rec.attrs;
  return p.attrs || {};
}

function pointMarkers(p) {
  if (p && Array.isArray(p.tags)) return p.tags;
  return markersOf(p || {});
}

/**
 * Fault, FDD-result and fault-timeline points. They stay in the model.
 * Overview lists and the visual model (tree, unclassified checks) omit them.
 */
function isDiagnosticPoint(p) {
  if (!p) return false;
  const tags = pointMarkers(p);
  if (tags.some((t) => t === "fault" || t === "fdd" || t === "fault_timeline" || t === "timeline" || /timeline/i.test(String(t)))) return true;
  const a = pointAttrs(p);
  if (a.ruleRef || a.fddOutput || a.fddKind || a.fddTimelineOf) return true;
  const type = String(a.type || "");
  return type === "fdd-result" || type === "fdd-fault-timeline";
}

/** Ids a device equipRef or a point equipRef may use for this equipment record. */
function equipKeys(equip) {
  const a = (equip && equip.attrs) || {};
  return [a.id, equip && equip.name, equip && equip.uuid, a.uuid].map(refId).filter(Boolean);
}

function pointRef(p, key) {
  if (!p) return "";
  if (p[key]) return refId(p[key]);
  return refId(pointAttrs(p)[key]);
}

/**
 * DEVICE records under this equipment, plus a synthetic node for a deviceRef that has no record.
 * A device matches when its equipRef is this equipment's id, name or uuid, or a point on the
 * equipment names it. Orphan devices (equipRef that does not match, or only a point deviceRef)
 * still appear.
 * @returns {{rec: object, synthetic: boolean}[]}
 */
function devicesForEquip(equip, devices, points) {
  const keys = new Set(equipKeys(equip));
  const onEquip = (points || []).filter((p) => keys.has(pointRef(p, "equipRef")));
  const wanted = new Set();
  const out = [];
  for (const d of devices || []) {
    const did = refId(idOf(d));
    const byEquip = keys.has(refId((d.attrs || {}).equipRef));
    const byPoint = !!did && onEquip.some((p) => pointRef(p, "deviceRef") === did);
    if (!byEquip && !byPoint) continue;
    if (did) wanted.add(did);
    out.push({ rec: d, synthetic: false });
  }
  for (const p of onEquip) {
    const did = pointRef(p, "deviceRef");
    if (!did || wanted.has(did)) continue;
    wanted.add(did);
    out.push({ rec: { name: did, pointType: "DEVICE", attrs: { id: did, dis: did, markers: "device" } }, synthetic: true });
  }
  return out;
}

/**
 * Devices the dashboard counts on a site: the same set the Haystack tree shows
 * (DEVICE records under the site's equipment, plus a synthetic node for a
 * point deviceRef with no record). DEVICE records that only carry this site's
 * siteRef are included too. Diagnostic points do not contribute devices.
 */
function devicesOnSite(model, site) {
  const siteId = refId(site);
  if (!siteId || !model) return [];
  const onSitePts = (model.points || []).filter((p) => refId(p.siteRef) === siteId && !isDiagnosticPoint(p));
  const equips = (model.equips || []).filter((e) => refId((e.attrs || {}).siteRef) === siteId);
  const seen = new Set();
  const out = [];
  const add = (rec) => {
    if (!rec) return;
    const key = refId(idOf(rec)) || rec.uuid || "";
    if (key) {
      if (seen.has(key)) return;
      seen.add(key);
    }
    out.push(rec);
  };
  for (const equip of equips) {
    for (const { rec } of devicesForEquip(equip, model.devices, onSitePts)) add(rec);
  }
  for (const d of model.devices || []) {
    if (refId((d.attrs || {}).siteRef) === siteId) add(d);
  }
  return out;
}

/** DEVICE records, including a device marker that NF did not store as pointType DEVICE. */
function isDeviceRecord(r) {
  const t = String((r && r.pointType) || "").toUpperCase();
  if (t === "DEVICE") return true;
  const tags = markersOf(r || {});
  return tags.includes("device") && !tags.includes("point") && t !== "SITE" && t !== "EQUIPMENT" && t !== "POINT";
}

/** @param {NfRecord} r @returns {OfddPoint} */
function toPoint(r) {
  const a = r.attrs || {};
  const tags = markersOf(r);
  const equipRefs = Array.isArray(r._openfddEquipRefs) && r._openfddEquipRefs.length
    ? [...r._openfddEquipRefs]
    : (a.equipRef ? [String(a.equipRef)] : []);
  return {
    uuid: r.uuid, tags, dis: a.dis || r.name, units: a.unit || "", kind: a.kind || "Number",
    name: tags.filter((t) => !GENERIC.has(t) && t !== "sensor").join(" ") || r.name,
    equipRef: a.equipRef || equipRefs[0] || "", equipRefs, weatherStationRef: a.weatherStationRef || "", siteRef: a.siteRef || "",
    deviceRef: a.deviceRef || "", objectId: a.object_id || "", bacnet: a.bacnet_object || "",
    cls: a.class || "", latest: r.latestValue, rec: r,
  };
}

/** Whole site model: entity records plus every point on every modeled site. */
/** @returns {Promise<OfddModel>} */
async function loadModel() {
  const recs = await queryAll({ layer: "model" });
  const of = (t) => recs.filter((r) => r.pointType === t);
  /** @type {OfddModel} */
  const model = { sites: of("SITE"), equips: of("EQUIPMENT"), devices: recs.filter(isDeviceRecord), points: [] };
  if (!model.sites.length) {
    throw new Error("no Haystack site in this NF's model layer; tag the site, equipment and points first");
  }
  const noteSites = /** @type {any} */ (globalThis).noteModelSiteCount;
  if (typeof noteSites === "function") noteSites(model.sites.length);
  model.points = await loadPoints(model);
  return model;
}

/** Points for every site in the model (cheap enough to re-run on the live loop). */
/** @param {OfddModel} model @returns {Promise<OfddPoint[]>} */
async function loadPoints(model) {
  const pages = await Promise.all(model.sites.map((s) =>
    queryAll({ layer: "default", structuredQuery: field("siteRef", idOf(s)) })));
  return pages.flat().filter((r) => !ENTITY_TYPES.includes(r.pointType)).map(toPoint);
}

// ---- marker check -----------------------------------------------------------------
/** Project Haystack 4 markers the app knows. Anything else on a record is the site's own tag. */
const HAYSTACK_MARKERS = new Set([
  "air", "water", "temp", "humidity", "pressure", "dewPoint", "co2", "flow", "enthalpy", "concentration", "device",
  "controller", "network", "bacnet", "modbus", "site", "space", "equip", "point", "sensor", "cmd", "sp", "his",
  "cur", "writable", "discharge", "outside", "zone", "return", "mixed", "exhaust", "inlet", "economizer",
  "damper_position", "fan", "run", "heat", "cool", "stage", "valve", "enable", "occ", "unocc", "ahu", "fcu", "vav",
  "weather", "weatherStation", "elec", "meter", "chilled", "hot", "plant", "boiler", "chiller", "hot-water-plant",
  "chilled-water-plant", "steam-plant",
]);

/** Every marker the rule catalog binds or gates on. @param {any} catalog @returns {Set<string>} */
function catalogMarkers(catalog) {
  const out = new Set();
  const add = (/** @type {string[]} */ list) => { for (const m of list || []) for (const part of [m, ...m.split("-")]) out.add(part); };
  for (const def of Object.values((catalog && catalog.roles) || {})) {
    for (const list of [def.markers, def.equip_markers, def.equip_forbid, def.forbid, ...(def.alt_markers || [])]) add(list);
  }
  for (const list of Object.values((catalog && catalog.equipment_kinds) || {})) add(list);
  return out;
}

/** The site's own tags, sorted: markers on equipment, devices and points that neither Haystack nor a rule uses. */
/** @param {OfddModel} model @param {any} [catalog] @returns {string[]} */
function siteOwnTags(model, catalog) {
  const used = catalogMarkers(catalog);
  const all = [...model.equips.flatMap(markersOf), ...model.devices.flatMap(markersOf), ...model.points.flatMap((p) => p.tags)];
  return [...new Set(all.filter((t) => !HAYSTACK_MARKERS.has(t) && !used.has(t)))].sort();
}
