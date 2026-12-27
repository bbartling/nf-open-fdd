// Opt-in checks on a real, disposable NF (#38). Without NF_LIVE_URL every test is skipped.
//   NF_LIVE_URL, NF_LIVE_OWNER=user:password, NF_LIVE_VIEWER=<bearer token of a read-only API client>; NF_LIVE_AUTH=off for an
//   instance that has no login.
//   NF_LIVE_SITES=2 states that the synthetic two-site model is loaded.
//   NF_LIVE_ALLOW_HOOK_RUNS=1 lets the tests start hooks of the installed app; NF keeps those runs in its run list.
// Every write below names something that does not exist or carries nothing, so a wrong answer still changes nothing. Refused logins
// may show in NF's audit log.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { AUTH, LIVE, call, differences, readOnlyRecordings, repeat, samplePoint } from "../../dev/nf-live.mjs";

const skip = LIVE ? false : "set NF_LIVE_URL";
const noLogin = process.env.NF_LIVE_AUTH === "off";
const needs = (role) => skip || (noLogin && "NF_LIVE_AUTH=off: the instance has no login") || (AUTH[role] || role === "anonymous" ? false : `set NF_LIVE_${role.toUpperCase()}`);
const hookRuns = needs("owner") && !noLogin ? needs("owner") : skip || (process.env.NF_LIVE_ALLOW_HOOK_RUNS === "1" ? false : "set NF_LIVE_ALLOW_HOOK_RUNS=1");
const owner = noLogin ? skip : needs("owner");
const app = "open-fdd";

const READS = [
  ["platform info", "GET", "/api/v1/platform/info"],
  ["app list", "GET", "/api/v1/apps"],
  ["points", "POST", "/api/v1/point/query", { layer: "model", pageSize: 1 }],
  ["hook runs", "GET", `/api/v1/apps/${app}/hooks/fdd/runs?page_size=1`],
];
const WRITES = [
  ["point records", "POST", "/api/v1/point/points", { points: [] }],
  ["point samples", "POST", "/api/v1/points/data", { points: [] }],
  // an app that does not exist: an empty updateMask on a real one may mean "replace everything"
  ["app settings", "PATCH", "/api/v1/apps/no-such-app", { updateMask: ["description"], description: "" }],
  ["start a hook", "POST", `/api/v1/apps/${app}/hooks/no-such-hook`, {}],
  ["delete a file", "DELETE", `/api/v1/apps/${app}/files/static/no-such-file.js`],
];
const refused = (status) => status === 401 || status === 403;

for (const role of ["anonymous", "viewer", "owner"]) {
  for (const [what, method, route, body] of READS) {
    test(`${role}: read ${what}`, { skip: needs(role) }, async () => {
      const { status } = await call(method, route, { auth: AUTH[role], body, step: what });
      // no login: NF gives platform info to anyone; behind deploy/nf-caddy the points are open too, for the wall display. Nothing else is.
      if (role === "anonymous") assert.ok(refused(status) || (["platform info", "points"].includes(what) && status === 200), `anonymous got ${status}`);
      else assert.equal(status, 200);
    });
  }
  for (const [what, method, route, body] of WRITES) {
    test(`${role}: write ${what}`, { skip: needs(role) }, async () => {
      const { status } = await call(method, route, { auth: AUTH[role], body, step: what });
      assert.equal(refused(status), role !== "owner", `${role} got ${status}`);
    });
  }
}

test("a wrong password and a made-up token are refused", { skip: needs("owner") }, async () => {
  for (const auth of [`Basic ${Buffer.from("nobody:wrong").toString("base64")}`, "Bearer stale.token.value"]) {
    const { status } = await call("GET", "/api/v1/apps", { auth, step: "bad credentials" });
    assert.ok(refused(status), `got ${status}`);
  }
});

const hook = async (id, args) => {
  const start = await call("POST", `/api/v1/apps/${app}/hooks/${id}`, { auth: AUTH.owner, body: args, step: `start ${id}` });
  assert.equal(start.status, 200, `start ${id}`);
  for (let i = 0; i < 60; i += 1) {
    const { body } = await call("GET", `/api/v1/apps/${app}/hooks/${id}/runs?page_size=5&include_results=true&include_logs=true`, { auth: AUTH.owner, step: `poll ${id}` });
    const run = body.runs.find((r) => r.pid === start.body.pid);
    if (run?.endTime) return run;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`${id} did not finish in a minute`);
};
const answers = (run) => (run.results[""]?.events || []).map((event) => { try { return JSON.parse(event.message); } catch { return null; } }).filter(Boolean);

test("the schema hook runs on this NF and answers through its events", { skip: hookRuns }, async () => {
  const run = await hook("schema", {});
  assert.equal(run.state, "STATE_SUCCESS");
  assert.equal(run.results[""].returnValue, "");
  assert.ok(answers(run).some((answer) => answer.ok !== undefined), "one event is the JSON answer");
});

test("a replayed request starts its own run and leaves the first one alone", { skip: hookRuns }, async () => {
  const [first, second] = [await hook("schema", {}), await hook("schema", {})];
  assert.notEqual(first.pid, second.pid);
});

test("tuning refuses a stale revision", { skip: hookRuns }, async (t) => {
  // a reset that expects revision 999999 of a site nobody has: the check comes before the write, in one transaction
  const run = await hook("tuning", { action: "reset", site: `no-such-site-${randomUUID()}`, expected_revision: "999999" });
  const answer = answers(run).find((a) => a.ok === false);
  if (answer && /timescale/i.test(answer.error) && answer.code !== "revision_conflict") return t.skip("tuning needs the TimescaleDB backend");
  assert.equal(answer?.code, "revision_conflict");
});

test("two sites: a point belongs to exactly one, and both have equipment", { skip: owner || (process.env.NF_LIVE_SITES === "2" ? false : "set NF_LIVE_SITES=2") }, async () => {
  const model = [];
  for (;;) {        // the app's own result points are in the model too, so it can be longer than one page
    const { body } = await call("POST", "/api/v1/point/query", { auth: AUTH.owner, step: "model", body: { layer: "model", pageSize: 1000, pageOffset: model.length } });
    model.push(...body.points);
    if (!body.points.length || model.length >= Number(body.totalCount)) break;
  }
  const of = (type) => model.filter((p) => p.pointType === type);
  const sites = new Set(of("SITE").map((s) => s.attrs.id));
  assert.equal(sites.size, 2);
  const equipped = new Set(of("EQUIPMENT").map((e) => e.attrs.siteRef));
  assert.ok(equipped.size === 2 && [...equipped].every((id) => sites.has(id)), "each site has equipment, and no other site does");   // no names in the message
  for (const point of of("POINT")) assert.ok(sites.has(point.attrs.siteRef), "a point names one of the two sites");
});

test("the committed recordings still describe this NF", { skip: owner }, async (t) => {
  const uuid = await samplePoint(AUTH.owner);
  for (const known of readOnlyRecordings()) {
    await t.test(known.id, async () => assert.deepEqual(differences(await repeat(known, AUTH.owner, uuid), known), []));
  }
});
