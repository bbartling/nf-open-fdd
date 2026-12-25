// The live recorder never writes a name, address, tag, number or credential (#37, #38). No NF needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { credentials, differences, readOnlyRecordings, recording, scrub } from "../dev/nf-live.mjs";

const SECRETS = ["Example Tower", "ahu-7", "10.1.2.3", "secret-id", "s3cret", "exampleTag", "West Wing", "aaaaaaaa-1111-4222-8333-444444444444",
  // shapes that look like protocol words
  "EXAMPLE_HQ_AHU_01", "NF_EDGE_PROD_01", "J_SMITH", "BEARER_TOKEN_PROD", "eyJhbGciOi", "example-hq-model", "tenant-example-prod", "example-custom-hook",
  "failed connecting to 10.24.8.15:5432 as db_admin", "1234567890", "41.8781", "example-db.internal", "example-host-01.lan", "10.20.30.40", "nestedTag",
  "47808", "260001", "43.07", "-89.4", "21.5", "2026-11-28"];
const answer = {
  totalCount: "1234567890", nextPageToken: "eyJhbGciOi", siteName: "Example Tower", address: "10.1.2.3", latitude: 43.07, lng: -89.4, port: 47808,
  hostname: "NF_EDGE_PROD_01", username: "J_SMITH", geoLat: "41.8781", bearer: "BEARER_TOKEN_PROD", auth: { clientId: "secret-id", clientSecret: "s3cret" },
  status: "failed connecting to 10.24.8.15:5432 as db_admin", group: "tenant-example-prod", hookId: "example-custom-hook",
  options: { "example-db.internal": { nestedTag: true } }, results: { "example-host-01.lan": { returnValue: "West Wing" } },
  points: [{ uuid: SECRETS[7], name: "Example Tower ahu-7", layer: "example-hq-model", pointType: "POINT", units: "DEGREES_CELSIUS", writability: "WRITABILITY_UNKNOWN",
    attrs: { exampleTag: "West Wing", siteRef: "EXAMPLE_HQ_AHU_01", nested: { "10.20.30.40": "POINT" } }, hpldata: { deviceId: 260001, macAddress: [10, 20, 30, 40] },
    latestValue: { ts: "2026-11-28T14:00:00Z", double: 21.5 } }],
};

test("nothing the public recordings do not show survives, and the shape does", () => {
  const got = scrub(answer), text = JSON.stringify(got);
  for (const secret of SECRETS) assert.ok(!text.includes(secret), secret);
  assert.ok(!/\b(10|20|30|40)\b/.test(text), "no part of an address");
  assert.equal(got.totalCount, "1");
  const [point] = got.points;
  assert.deepEqual([point.pointType, point.units, point.latestValue.double, point.latestValue.ts], ["POINT", "DEGREES_CELSIUS", 1, "2026-01-01T00:00:00Z"]);
  assert.match(point.uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(Object.keys(point.attrs).length, 3);
  assert.deepEqual(scrub(answer), got, "one run gives one token per text");
});

test("the committed recordings keep their fields and enums", () => {
  for (const { id, response } of readOnlyRecordings()) {
    if (response.contentType === "application/json") assert.deepEqual(differences({ ...response }, { response }), [], id);
  }
});

test("a difference never names what the live NF calls it", () => {
  const known = readOnlyRecordings().find((r) => r.id === "platform__info");
  const lines = differences({ ...known.response, body: { ...known.response.body, "Example Tower": "West Wing" } }, known);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /key-[0-9a-f]{8}/);
});

test("a recording keeps the status and cache policy, not the realm or a text body", () => {
  const headers = new Headers({ "cache-control": "no-store", "www-authenticate": 'Basic realm="Example Tower"' });
  const got = recording({ id: "x", request: { method: "GET", path: "/" } }, { status: 401, contentType: "text/plain", headers, text: "Example Tower says no", body: "" });
  assert.equal(got.response.headers["cache-control"], "no-store");
  assert.ok(!JSON.stringify(got).includes("Example"));
});

test("only reads are repeated on a live instance, and an unknown point stays unknown", () => {
  const known = readOnlyRecordings();
  assert.ok(known.length > 25, String(known.length));
  for (const { id, request } of known) assert.ok(request.method === "GET" || request.path === "/api/v1/point/query", id);
  assert.ok(!known.find((r) => r.id === "point_data__unknown_uuid").request.path.includes("<sim-point-uuid>"));
});

test("a header or content type is kept only when every word of it is standard", () => {
  const made = (cacheControl, contentType) => recording({ id: "x", request: {} },
    { status: 200, contentType, headers: new Headers({ "cache-control": cacheControl }), text: "", body: "" }).response;
  for (const ok of ["no-store", "public, max-age=3600", "private,no-cache"]) assert.equal(made(ok, "text/plain").headers["cache-control"], ok);
  for (const odd of ["example-host-01", "no-store, example-host-01", "max-age=example"]) {
    assert.match(made(odd, "text/plain").headers["cache-control"], /^cache-control-[0-9a-f]{8}$/, odd);
  }
  assert.equal(made("no-store", "application/json").contentType, "application/json");
  assert.match(made("no-store", "application/x-example-host-01").contentType, /^content-type-[0-9a-f]{8}$/);
});

test("answers that differ between NF 3.10 builds are accepted, anything else is still reported", () => {
  const known = (id) => readOnlyRecordings().find((r) => r.id === id);
  const local = known("bacnet__local_objects"), body = { ...local.response.body, totalCount: "3" };
  assert.deepEqual(differences({ ...local.response, body }, local), []);
  assert.equal(differences({ ...local.response, body: { totalCount: "3" } }, local).length, 1, "the objects themselves are not optional");
  const root = known("static__redirect");
  assert.deepEqual(differences({ status: 200, contentType: "text/html" }, root), []);
  assert.equal(differences({ status: 404, contentType: "text/html" }, root).length, 2);
});

test("a login with a password is Basic, a viewer's token is a bearer token", () => {
  assert.deepEqual([credentials(""), credentials("a:b"), credentials("token.of.a-client")], ["", "Basic YTpi", "Bearer token.of.a-client"]);
});
