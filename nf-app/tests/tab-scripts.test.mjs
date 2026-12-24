// Scripts only one tab uses are fetched when it first opens (#41).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const read = (name) => fs.readFileSync(new URL(`../static/${name}`, import.meta.url), "utf8");
const source = read("app-core.js");
const loader = source.slice(source.indexOf("const tabScripts = new Map()"), source.indexOf("function renderTab("));

function page(leaves = "globalThis.ofddExport = {}") {
  const added = [];
  const document = {
    querySelectorAll: (selector) => (selector === 'script[data-tab-script="export"]' ? [{ src: "https://nf.example.test/export.js?v=1" }] : []),
    createElement: () => ({ remove() { this.removed = true; } }),
    head: { append: (script) => { added.push(script); const done = () => script.onload(); script.loaded = () => { vm.runInContext(leaves, context); done(); }; } },
  };
  const context = vm.createContext({ document });
  vm.runInContext(loader, context);
  return { added, load: (tab) => context.loadTabScripts(tab) };
}

test("a tab's script is added once, from the address the page names", async () => {
  const { added, load } = page();
  const first = load("export"), second = load("export");
  assert.equal(added.length, 1);
  assert.equal(added[0].src, "https://nf.example.test/export.js?v=1");
  added[0].loaded();
  await Promise.all([first, second]);
  await load("charts");
  assert.equal(added.length, 1, "a tab without its own script adds nothing");
});

test("a failed load is reported and tried again the next time", async () => {
  const { added, load } = page();
  const failed = load("export");
  added[0].onerror();
  await assert.rejects(failed, /could not load export/);
  assert.ok(added[0].removed);
  const again = load("export");
  assert.equal(added.length, 2);
  added[1].loaded();
  await again;
});

test("a page served instead of the script counts as a failed load", async () => {
  const { added, load } = page("0");      // onload fires, nothing is defined
  const first = load("export");
  added[0].loaded();
  await assert.rejects(first, /could not load export/);
  assert.ok(added[0].removed);
  load("export").catch(() => {});
  assert.equal(added.length, 2, "the next visit tries again");
});

test("opening Export twice while its script loads renders it once", async () => {
  const app = read("app.js"), from = app.indexOf("let exportOpened");
  const rendered = [];
  let arrive;
  const loading = new Promise((resolve) => { arrive = resolve; });
  const context = vm.createContext({ ofddTabs: {}, activeTab: "export", model: {}, scope: {}, exportEquipId: () => "", queryTimescaleHistory() {},
    loadTabScripts: () => loading, ofddExport: { render: (o) => rendered.push(o) } });
  vm.runInContext(app.slice(from, app.indexOf("\n};", from) + 3), context);
  const visits = [context.ofddTabs.export(), context.ofddTabs.export()];
  arrive();
  await Promise.all(visits);
  assert.equal(rendered.length, 1);
});

test("the page names the export script without running it, and no inline script or handler was added", () => {
  const html = read("index.html");
  for (const [tab, file] of [["export", "export.js"]]) {
    assert.ok(html.includes(`<script type="text/plain" data-tab-script="${tab}" src="${file}"></script>`));
    assert.ok(!html.includes(`<script defer src="${file}">`));
  }
  for (const [, body] of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) assert.equal(body.trim(), "");
});
