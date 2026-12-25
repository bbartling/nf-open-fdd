// The Overview occupancy editor (static/occupancy-editor.js) on a small fake DOM: seven day rows with times, one Save on both
// engines, an invalid row that blocks nothing but Save, and the read-only view.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const dir = new URL("../static/", import.meta.url);

class El {
  constructor(tag) { Object.assign(this, { tagName: tag, children: [], attrs: {}, on: {}, textContent: "", value: "", checked: false, disabled: false, hidden: false, isConnected: true, id: "", className: "" }); }
  append(...n) { this.children.push(...n); }
  replaceChildren(...n) { this.children = n; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  addEventListener(t, f) { (this.on[t] ||= []).push(f); }
  async fire(t) { for (const f of this.on[t] || []) await f({ target: this }); }
  all() { return [this, ...this.children.flatMap((c) => (c.all ? c.all() : []))]; }
}

/** hook: (args) => answer of the tuning hook; settings: what a viewer with no login gets. */
async function open({ hook = () => ({ ok: true, source: "default", active: {} }), settings = null, publicSettings = null } = {}) {
  const host = new El("section"), calls = [], redraws = [];
  const ctx = vm.createContext({ console, Date, Math, JSON, Intl, document: {
    getElementById: (id) => (id === "overviewOccupancy" ? host : null), createElement: (t) => new El(t), createElementNS: (_ns, t) => new El(t) } });
  for (const f of ["zone-band.js", "occupancy.js", "schedule.js", "occupancy-editor.js"]) vm.runInContext(readFileSync(new URL(f, dir), "utf8"), ctx, { filename: f });
  ctx.ofddTuning = { callHook: async (a) => { calls.push(a); return hook(a); } };
  if (settings) { ctx.viewerReadOnly = true; ctx.ofddPublicSettings = Promise.resolve(settings); }
  if (publicSettings) ctx.ofddPublicSettings = Promise.resolve(publicSettings);
  const draw = () => ctx.ofddOccupancyEditor.render({ site: "acme", timezone: "America/New_York", onChange: () => { redraws.push(1); } });
  await draw();
  const $ = (id) => host.all().find((n) => n.id === id);
  const set = async (id, value) => { const e = $(id); if (typeof value === "boolean") e.checked = value; else e.value = value; await e.fire("change"); };
  return { host, ctx, calls, redraws, draw, $, set, status: () => $("occStatus").textContent, charts: () => ctx.ofddOccCalendars.acme };
}
const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const plain = (x) => JSON.parse(JSON.stringify(x));

test("the default is written out for every day, Saturday and Sunday too, and nothing is collapsed", async () => {
  const e = await open();
  const rows = DAYS.map((d) => [$val(e, `occOn-${d}`, "checked"), $val(e, `occStart-${d}`), $val(e, `occEnd-${d}`), e.$(`occDay-${d}`).textContent]);
  assert.deepEqual(rows.slice(0, 5), Array(5).fill([true, "07:00", "17:00", "10 h"]));
  assert.deepEqual(rows.slice(5), Array(2).fill([true, "09:00", "13:00", "4 h"]));
  assert.equal(e.$("occSource").textContent, "Default schedule");
  assert.equal(e.$("occHours").textContent, "58 h a week");
  assert.match(e.status(), /^Not saved yet\. .*NF schedule.*58 h a week/);
  assert.equal(e.$("occTimezone").value, "America/New_York");
  assert.equal(e.host.all().filter((n) => n.tagName === "details").length, 0);
  assert.equal(e.charts(), undefined, "an unsaved default does not replace the site's NF schedule");
});
const $val = (e, id, prop = "value") => e.$(id)[prop];

test("Save is there on both engines, stores the document and shows the revision", async () => {
  const e = await open({ hook: (a) => (a.action === "save" ? { ok: true, calendar: a.overrides.calendar, revision: 1 } : { ok: true, source: "default", active: {} }) });
  assert.equal(e.$("occSave").hidden, false);
  assert.equal(e.$("occSave").disabled, false, "the default itself can be saved");
  await e.set("occEnd-fri", "15:30");
  assert.equal(e.status(), "Unsaved changes");
  assert.equal(e.$("occDay-fri").textContent, "8.5 h");
  assert.equal(e.$("occSource").textContent, "Custom schedule");
  assert.equal(e.charts().days.fri.end, "15:30", "the charts follow the draft");
  await e.$("occSave").fire("click");
  const sent = plain(e.calls.at(-1));
  assert.deepEqual([sent.action, sent.site, sent.scope, sent.rule_id, sent.expected_revision], ["save", "acme", "site", "OCC-CALENDAR", 0]);
  assert.equal(sent.overrides.calendar.days.fri.end, "15:30");
  assert.equal(e.status(), "Saved (revision 1)");
  assert.equal(e.$("occSave").disabled, true, "nothing left to save");
});

test("an invalid day blocks Save only: the other days stay editable, and the message is in one place", async () => {
  const e = await open();
  await e.set("occStart-tue", "");
  assert.equal(e.status(), "Not saved: Tuesday needs a start and an end time");
  assert.equal(e.$("occSave").disabled, true);
  const lit = () => e.host.all().filter((n) => n.attrs.class === "occ-on").length;
  assert.deepEqual([e.$("occHours").textContent, lit()], ["– a week", 6], "no total, and no bar for the unfinished day");
  await e.set("occEnd-wed", "12:00");
  assert.equal(e.$("occDay-wed").textContent, "5 h");
  assert.equal(e.$("occEnd-wed").disabled, false);
  assert.match(e.status(), /Tuesday/);
  assert.equal(e.host.all().filter((n) => /Tuesday needs/.test(n.textContent)).length, 1);
  await e.set("zbHi", "25");
  await e.$("zbHi").fire("input");
  assert.match(e.status(), /Tuesday/, "moving the temperature range does not hide the error");
  await e.set("occOn-fri", false);
  assert.equal(lit(), 5, "the other bars follow their rows meanwhile");
  await e.set("occOn-fri", true);
  await e.set("occStart-tue", "08:00");
  assert.equal(e.status(), "Unsaved changes");
  assert.deepEqual([e.$("occHours").textContent, lit()], ["52 h a week", 7]);
  assert.equal(e.$("occSave").disabled, false);
  assert.deepEqual([e.charts().days.wed.end, e.charts().days.tue.start, e.charts().zone_band.hi_c], ["12:00", "08:00", 25], "every edit made meanwhile counts");
});

test("a day can be closed, can run past midnight, and says so; an overlap names both days", async () => {
  const e = await open();
  await e.set("occOn-sun", false);
  assert.equal(e.$("occDay-sun").textContent, "Closed");
  assert.equal(e.$("occStart-sun").disabled, true);
  await e.set("occStart-sat", "20:00"); await e.set("occEnd-sat", "02:00");
  assert.equal(e.$("occDay-sat").textContent, "6 h, ends next day");
  const bar = (d) => e.$(`occDay-${d}`) && e.host.all().filter((n) => n.attrs.class === "occ-bar")[DAYS.indexOf(d)].children.filter((r) => r.attrs.class === "occ-on").map((r) => [r.attrs.x, r.attrs.width]);
  assert.deepEqual(bar("sat"), [["1200", "240"]]);
  assert.deepEqual(bar("sun"), [["0", "120"]], "the bar of the next day shows the hours after midnight");
  await e.set("occStart-mon", "20:00"); await e.set("occEnd-mon", "09:00");
  assert.match(e.status(), /mon 20:00-09:00 runs into tue 07:00-17:00/);
});

test("Copy Monday to weekdays leaves the weekend; Reset to default brings every day back and keeps the zone and range", async () => {
  const e = await open();
  await e.set("zbLo", "20"); await e.$("zbLo").fire("input");
  await e.set("occTimezone", "Europe/Paris");
  await e.set("occStart-mon", "06:00");
  await e.$("occCopy").fire("click");
  assert.deepEqual(DAYS.map((d) => e.$(`occStart-${d}`).value), ["06:00", "06:00", "06:00", "06:00", "06:00", "09:00", "09:00"]);
  await e.set("occEnd-mon", "");
  await e.$("occDefault").fire("click");
  assert.deepEqual(DAYS.map((d) => e.$(`occStart-${d}`).value), ["07:00", "07:00", "07:00", "07:00", "07:00", "09:00", "09:00"]);
  assert.equal(e.status(), "Unsaved changes");
  assert.deepEqual([e.charts().timezone, e.charts().zone_band.lo_c], ["Europe/Paris", 20]);
});

test("the `schedule` app option shows as the start; Save gives the site its own calendar", async () => {
  const calendar = { timezone: "America/New_York", days: { sat: { occupied: false } } };
  const e = await open({ hook: () => ({ ok: true, source: "option", calendar, active: {} }) });
  assert.equal(e.$("occOn-sat").checked, false);
  assert.match(e.status(), /`schedule` app option.*Save/);
  assert.equal(e.$("occSave").disabled, false);
  assert.equal(e.charts().days.sat.occupied, false, "the charts follow the option");
});

test("when someone else saved first, the page says to reload and does not offer a retry that must fail", async () => {
  const e = await open({ hook: (a) => (a.action === "get" ? { ok: true, source: "default", active: {} } : { ok: false, code: "revision_conflict", active_revision: 4, error: "revision conflict on OCC-CALENDAR" }) });
  await e.set("occEnd-mon", "18:00");
  await e.$("occSave").fire("click");
  assert.equal(e.status(), "Not saved: someone else saved this calendar (revision 4). Reload the page to see it, then make your change again.");
  await e.set("occEnd-tue", "18:00");
  assert.match(e.status(), /Reload the page/, "another edit does not hide it");
  assert.equal(e.$("occSave").disabled, true);
});

test("a login that may only read sees the calendar, and a refused Save says why", async () => {
  const refuse = () => { throw new Error("/api/v1/apps/open-fdd/hooks/tuning → HTTP 401"); };
  const saved = { timezone: "America/Chicago", days: { mon: { occupied: true, start: "06:00", end: "10:00" } } };
  const e = await open({ hook: refuse, publicSettings: { calendars: { acme: saved } } });
  assert.equal(e.$("occEnd-mon").value, "10:00");
  assert.deepEqual([e.status(), e.$("occSave").hidden, e.$("occEnd-mon").disabled], ["Read-only view", true, true]);
  const later = await open({ hook: (a) => (a.action === "get" ? { ok: true, source: "default", active: {} } : refuse()) });
  await later.set("occEnd-mon", "18:00");
  await later.$("occSave").fire("click");
  assert.equal(later.status(), "Not saved: this login can view but not change the calendar (your changes are kept)");
  assert.equal(later.$("occEnd-mon").value, "18:00");
});

test("a failed Save keeps the edits and can be retried; a failed read edits nothing", async () => {
  let fail = true;
  const e = await open({ hook: (a) => (a.action === "get" ? { ok: true, source: "default", active: {} } : fail ? { ok: false, error: "no database" } : { ok: true, calendar: a.overrides.calendar, revision: 3 }) });
  await e.set("occEnd-mon", "18:00");
  await e.$("occSave").fire("click");
  assert.match(e.status(), /^Not saved: no database.*Save to retry/);
  assert.equal(e.$("occEnd-mon").value, "18:00");
  fail = false;
  await e.$("occSave").fire("click");
  assert.equal(e.status(), "Saved (revision 3)");
  const broken = await open({ hook: () => ({ ok: false, error: "no database" }) });
  assert.ok(broken.host.all().some((n) => n.textContent === "Read only: no database"));
  assert.equal(broken.$("occSave"), undefined);
});

test("a viewer with no login sees the calendar and can change nothing; no tuning hook", async () => {
  const own = { timezone: "America/Chicago", days: { mon: { occupied: true, start: "06:00", end: "10:00" } } };
  for (const [settings, start, want] of [
    [{ timescale: false, schedule: "" }, "07:00", /No calendar is saved/],
    [{ timescale: false, schedule: JSON.stringify(own) }, "06:00", /^Read-only view$/],
    [{ timescale: false, calendars: { acme: own }, schedule: "" }, "06:00", /^Read-only view$/],
    [{ timescale: true, calendars: { acme: own } }, "06:00", /^Read-only view$/],
  ]) {
    const e = await open({ settings });
    assert.deepEqual(e.calls, []);
    assert.equal(e.$("occStart-mon").value, start);
    assert.match(e.status(), want);
    for (const id of ["occSave", "occDefault", "occCopy", "zbDefault"]) assert.equal(e.$(id).hidden, true, id);
    for (const id of ["occTimezone", "zbLo", "zbHi", ...DAYS.flatMap((d) => [`occOn-${d}`, `occStart-${d}`, `occEnd-${d}`])]) assert.equal(e.$(id).disabled, true, id);
    assert.equal(!!e.charts(), start === "06:00", "a stored calendar still drives the charts");
  }
});
