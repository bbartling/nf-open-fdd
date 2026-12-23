// The live recorder never writes a name, address, tag or credential (#37, #38). No NF needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readOnlyRecordings, recording, scrub } from "../dev/nf-live.mjs";

const SECRETS = ["Acme Tower", "ahu-7", "10.1.2.3", "secret-id", "s3cret", "acmeTag", "West Wing", "aaaaaaaa-1111-4222-8333-444444444444"];
const answer = {
  totalCount: "1",
  points: [{ uuid: SECRETS[7], name: "Acme Tower ahu-7", layer: "model", pointType: "POINT", units: "DEGREES_CELSIUS", writability: "WRITABILITY_UNKNOWN",
    attrs: { acmeTag: "West Wing", siteRef: "ahu-7" }, latestValue: { ts: "2026-11-28T14:00:00Z", double: 21.5 } }],
  siteName: "Acme Tower", address: "10.1.2.3", latitude: 43.07, auth: { clientId: "secret-id", clientSecret: "s3cret" },
};

test("scrub keeps the shape and protocol words and replaces everything else", () => {
  const got = scrub(answer);
  for (const secret of SECRETS) assert.ok(!JSON.stringify(got).includes(secret), secret);
  assert.equal(got.latitude, 0);
  assert.equal(got.totalCount, "1");
  assert.equal(got.auth.clientSecret, "<redacted>");
  const [point] = got.points;
  assert.deepEqual([point.layer, point.pointType, point.units, point.latestValue.double], ["model", "POINT", "DEGREES_CELSIUS", 21.5]);
  assert.deepEqual(scrub(answer), got, "the same input gives the same tokens");
});

test("a recording keeps the status and cache policy, not the realm or a text body", () => {
  const headers = new Headers({ "cache-control": "no-store", "www-authenticate": 'Basic realm="Acme Tower"' });
  const got = recording({ id: "x", request: { method: "GET", path: "/" } }, { status: 401, contentType: "text/plain", headers, text: "Acme Tower says no", body: "" });
  assert.equal(got.response.headers["cache-control"], "no-store");
  assert.ok(!JSON.stringify(got).includes("Acme"));
});

test("only reads are repeated on a live instance", () => {
  const known = readOnlyRecordings();
  assert.ok(known.length > 25, String(known.length));
  for (const { id, request } of known) assert.ok(request.method === "GET" || request.path === "/api/v1/point/query", id);
});
