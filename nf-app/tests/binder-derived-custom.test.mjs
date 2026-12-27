// node --test nf-app/tests/binder-derived-custom.test.mjs — nf#48: a derived role is never bound from tags, and a role with
// custom markers binds only a point that carries them. Every role of the catalog is covered, so a new one is too.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const dir = new URL("../static/", import.meta.url);
const read = (f) => readFileSync(new URL(f, dir), "utf8");
const catalog = JSON.parse(read("fdd-catalog.json"));
const ctx = vm.createContext({ console, URLSearchParams, TextDecoder, atob, btoa });
for (const f of ["paging.js", "nf.js", "model.js", "fdd.js"]) vm.runInContext(read(f), ctx, { filename: f });
const spec = { module: { exports: {} }, console };
vm.runInNewContext(read("plot-spec.js").replace("const api = {", "const api = { bindRoles,"), spec, { filename: "plot-spec.js" });

const BINDERS = { "fdd.js": vm.runInContext("bindRoles", ctx), "plot-spec.js": spec.module.exports.bindRoles };
const point = (tags) => ({ uuid: "p", name: "p", tags: ["point", ...tags], cls: "", equipRef: "E", siteRef: "s" });
/** A parent that satisfies the role's own equip gate, so only the tags decide. */
const parent = (def) => ({ name: "E", attrs: { id: "E", siteRef: "s", markers: ["equip", ...(def.equip_markers || [])].join(",") } });
const binds = (bind, role, tags) => bind([role], [point(tags)], catalog, parent(catalog.roles[role]))[role].length > 0;

const roles = Object.entries(catalog.roles);
const derived = roles.filter(([, d]) => d.binding_scope === "derived");
const custom = roles.filter(([, d]) => d.binding_scope !== "derived" && (d.custom_markers || []).length);

test("the catalog still has derived roles and custom-marker roles to check", () => {
  assert.ok(derived.length >= 5, `derived: ${derived.map(([r]) => r)}`);
  assert.ok(custom.length >= 1, `custom: ${custom.map(([r]) => r)}`);
});

for (const [file, bind] of Object.entries(BINDERS)) {
  test(`${file}: no derived role binds, whatever the point carries`, () => {
    for (const [role, def] of derived) {
      assert.equal(binds(bind, role, [...(def.markers || []), ...(def.custom_markers || [])]), false, role);
    }
  });

  test(`${file}: a custom-marker role binds only with every custom marker`, () => {
    for (const [role, def] of custom) {
      const all = [...def.markers, ...def.custom_markers];
      assert.equal(binds(bind, role, all), true, `${role} with ${all}`);
      for (const missing of def.custom_markers) assert.equal(binds(bind, role, all.filter((m) => m !== missing)), false, `${role} without ${missing}`);
    }
  });

  test(`${file}: a hot-water differential-pressure sensor fills no reset-request count`, () => {
    const p = { ...point(["hot", "water", "delta", "pressure", "sensor", "his", "cur"]), cls: "water-pressure-sensor" };
    const equip = { name: "HW", attrs: { id: "HW", siteRef: "s", markers: "equip,hot,water,plant" } };
    const got = bind(Object.keys(catalog.roles).filter((r) => r.includes("reset_request")), [p], catalog, equip);
    for (const [role, points] of Object.entries(got)) assert.equal(points.length, 0, role);
  });
}
