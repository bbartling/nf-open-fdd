// Talk to a real Normal Framework instance for the opt-in live lane (#37, #38). Nothing here runs without NF_LIVE_URL.
// Output is safe to paste: requests are named by recording id, never by URL, and record() scrubs every value it writes.
import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { FIXTURE_DIR } from "./nf-real.mjs";
import { shapeProblems } from "../tests/nf-shape.mjs";

const env = process.env;
export const LIVE = Boolean(env.NF_LIVE_URL);
const BASE = String(env.NF_LIVE_URL || "").replace(/\/+$/, "");
const basic = (login) => (login ? `Basic ${Buffer.from(login).toString("base64")}` : "");
/** "user:password" is Basic, anything else a bearer token. NF has one login with a password, the owner: a viewer is an API client's token. */
export const credentials = (value) => (!value ? "" : value.includes(":") ? basic(value) : `Bearer ${value}`);
/** By role, from NF_LIVE_OWNER and NF_LIVE_VIEWER; a role without one is "". */
export const AUTH = { anonymous: "", viewer: credentials(env.NF_LIVE_VIEWER), owner: credentials(env.NF_LIVE_OWNER) };

/** One request. Errors name the method and the step, never the host, user or body. */
export async function call(method, route, { auth = "", body, step = method } = {}) {
  const headers = { ...(auth ? { Authorization: auth } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) };
  let answer;
  try {
    answer = await fetch(BASE + route, { method, headers, redirect: "manual", signal: AbortSignal.timeout(30_000),
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  } catch (error) {
    throw new Error(`${step}: no answer from NF (${error.cause?.code || error.name})`);
  }
  const text = await answer.text();
  const contentType = (answer.headers.get("content-type") || "").split(";")[0];
  let parsed = text;
  if (contentType === "application/json" && text) {
    try { parsed = JSON.parse(text); } catch { throw new Error(`${step}: NF sent JSON that does not parse`); }   // never its text
  }
  return { status: answer.status, contentType, headers: answer.headers, text, body: parsed };
}

/** The recordings that only read, so they can be repeated on a live instance. */
export function readOnlyRecordings() {
  return fs.readdirSync(FIXTURE_DIR).filter((name) => name.endsWith(".json")).sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, name), "utf8")))
    .filter(({ id, request }) => (request.method === "GET" || request.path === "/api/v1/point/query")
      && !/^(commands__|hook_runs__|schedules__unknown|bacnet__readproperty)/.test(id));   // need state or devices of their own
}

/** A point uuid with recent samples, for the history recordings. */
export async function samplePoint(auth) {
  const { body } = await call("POST", "/api/v1/point/query", { auth, step: "find a point", body: { layer: "default", pageSize: 200 } });
  const point = (body.points || []).find((p) => p.latestValue) || (body.points || [])[0];
  if (!point) throw new Error("the instance has no points: load the synthetic model first");
  return point.uuid;
}

export async function repeat({ id, request }, auth, uuid) {
  return call(request.method, request.path.replace("<sim-point-uuid>", uuid), { auth, body: request.body, step: id });
}

// present only on points that have reported, come from a driver, or sit on a page that is not the last
const PER_POINT = ["latestValue", "hpldata", "nextPageToken"];
/** How a live answer differs from its recording: status, content type, JSON shape. */
export function differences(answer, { response, optional = [], also = [] }) {
  const out = [];
  // NF 3.10 builds differ in a few answers: `also` lists another status and type, `optional` the keys only some builds send
  if (also.some((o) => answer.status === o.status && answer.contentType === o.contentType)) return out;
  if (answer.status !== response.status) out.push(`status ${answer.status}, recorded ${response.status}`);
  if (answer.contentType !== response.contentType) out.push(`content type ${knownType(answer.contentType) || "none"}, recorded ${response.contentType || "none"}`);
  if (out.length || response.contentType !== "application/json") return out;
  // compared scrubbed, so a problem names a known key or a token, never a live name
  return shapeProblems(scrub(answer.body, "", Infinity), response.body, { optional: [...PER_POINT, ...optional] }).slice(0, 10);
}

// ---------------------------------------------------------------- scrubbing
// Nothing a live NF sends is written unless the committed recordings already show it: the same key, or the same short text
// under the same key (an enum, a layer, a unit). Every other key and text becomes a token. The salt is new in every run, so a
// token cannot be looked up and two runs cannot be linked.
const PUBLIC = { keys: new Set(), texts: new Set() };
const FREE_FORM = new Set(["attrs", "args", "configuration", "metadata", "labels"]);
(function learn(value, key = "", free = false) {
  if (Array.isArray(value)) for (const item of value) learn(item, key, free);
  else if (value && typeof value === "object") {
    for (const [name, item] of Object.entries(value)) {
      const inside = free || FREE_FORM.has(key);
      if (!inside && key !== "results") PUBLIC.keys.add(name);
      learn(item, name, inside);
    }
  } else if (typeof value === "string" && !free && value.length <= 40) PUBLIC.texts.add(`${key}=${value}`);
})(fs.readdirSync(FIXTURE_DIR).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, name), "utf8")).response.body));

const SALT = randomBytes(32);
const hash = (text) => createHmac("sha256", SALT).update(text).digest("hex");
const token = (prefix, text) => `${prefix}-${hash(text).slice(0, 8)}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The same JSON shape without the content: at most `most` items of a list. Booleans and null stay; every number becomes 1 or 0. */
export function scrub(value, key = "", most = 5, free = false) {
  if (Array.isArray(value)) return value.slice(0, most).map((item) => scrub(item, key, most, free));
  if (value && typeof value === "object") {
    const inside = free || FREE_FORM.has(key);
    return Object.fromEntries(Object.entries(value).slice(0, most * 12)
      .map(([name, item]) => [!inside && PUBLIC.keys.has(name) ? name : name === "" ? "" : token("key", name), scrub(item, name, most, inside)]));
  }
  if (typeof value === "number") return value ? 1 : 0;
  if (typeof value !== "string" || value === "") return value;
  if (/secret|token|password|clientid|license/i.test(key)) return "<redacted>";
  if (!free && PUBLIC.texts.has(`${key}=${value}`)) return value;
  if (/^-?\d+$/.test(value)) return "1";
  if (/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value)) return "2026-01-01T00:00:00Z";
  if (UUID.test(value)) return hash(value.toLowerCase()).replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, "$1-$2-4$3-8$4-$5");
  return token("text", value);
}

const HEADERS = ["cache-control", "etag", "www-authenticate"];
// kept as sent only when every part is a standard word; anything else (a host name looks just like one) becomes a token
const CACHE_CONTROL = /^(?:(?:no-cache|no-store|no-transform|must-revalidate|proxy-revalidate|public|private|immutable|(?:s-maxage|max-age|stale-while-revalidate|stale-if-error)=\d+)(?:, ?|$))+$/;
const CONTENT_TYPES = new Set(["", "application/json", "application/javascript", "text/javascript", "text/html", "text/css", "text/plain", "image/svg+xml", "image/png", "application/octet-stream", "application/grpc"]);
const knownType = (type) => (CONTENT_TYPES.has(type) ? type : token("content-type", type));
export function recording({ id, request }, answer) {
  const headers = Object.fromEntries(HEADERS.filter((name) => answer.headers.has(name))
    .map((name) => [name, name === "cache-control" && CACHE_CONTROL.test(answer.headers.get(name)) ? answer.headers.get(name) : token(name, answer.headers.get(name))]));
  const body = answer.contentType === "application/json" ? scrub(answer.body) : answer.contentType === "text/html" ? "<html>" : answer.text ? token("text", answer.text) : "";
  return { id, request, response: { status: answer.status, contentType: knownType(answer.contentType), headers, body } };
}
