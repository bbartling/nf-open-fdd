// Talk to a real Normal Framework instance for the opt-in live lane (#37, #38). Nothing here runs without NF_LIVE_URL.
// Output is safe to paste: requests are named by recording id, never by URL, and record() scrubs every value it writes.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { FIXTURE_DIR } from "./nf-real.mjs";
import { shapeProblems } from "../tests/nf-shape.mjs";

const env = process.env;
export const LIVE = Boolean(env.NF_LIVE_URL);
const BASE = String(env.NF_LIVE_URL || "").replace(/\/+$/, "");
const basic = (login) => (login ? `Basic ${Buffer.from(login).toString("base64")}` : "");
/** Credentials by role. NF_LIVE_OWNER and NF_LIVE_VIEWER are "user:password"; a role without one is "". */
export const AUTH = { anonymous: "", viewer: basic(env.NF_LIVE_VIEWER), owner: basic(env.NF_LIVE_OWNER) };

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
  return { status: answer.status, contentType, headers: answer.headers, text, body: contentType === "application/json" && text ? JSON.parse(text) : text };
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
export function differences(answer, { response }) {
  const out = [];
  if (answer.status !== response.status) out.push(`status ${answer.status}, recorded ${response.status}`);
  if (answer.contentType !== response.contentType) out.push(`content type ${answer.contentType || "none"}, recorded ${response.contentType || "none"}`);
  if (out.length || response.contentType !== "application/json") return out;
  return shapeProblems(answer.body, response.body, { optional: PER_POINT }).slice(0, 10);
}

// ---------------------------------------------------------------- scrubbing: keep shape and protocol words, replace the rest
const KEEP_KEYS = new Set(["layer", "kind", "state", "trigger", "status", "runtime", "pointType", "units", "displayUnits", "unit", "writability",
  "mode", "hookId", "group", "version", "minNfVersion", "nextPageToken", "totalCount", "pid", "invocationCount", "size"]);
const PROTOCOL = /^(|[A-Z][A-Z0-9]*(_[A-Z0-9]+)+|-?\d+(\.\d+)?|true|false|\d{4}-\d\d-\d\dT[\d:.]+Z)$/;
const token = (prefix, text) => `${prefix}-${createHash("sha256").update(text).digest("hex").slice(0, 8)}`;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

export function scrub(value, key = "") {
  if (Array.isArray(value)) return value.slice(0, 5).map((item) => scrub(item, key));
  if (value && typeof value === "object") {
    const freeForm = key === "attrs" || key === "args" || key === "configuration";
    return Object.fromEntries(Object.entries(value).slice(0, 60).map(([name, item]) => [freeForm ? token("tag", name) : name, scrub(item, name)]));
  }
  if (typeof value === "number" && /lat|lon/i.test(key)) return 0;
  if (typeof value !== "string") return value;
  if (/secret|token|password|clientid|license/i.test(key) && !KEEP_KEYS.has(key)) return value ? "<redacted>" : "";
  if (KEEP_KEYS.has(key) || PROTOCOL.test(value)) return value;
  if (new RegExp(`^${UUID.source}$`, "i").test(value)) {
    const hex = createHash("sha256").update(value.toLowerCase()).digest("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  }
  return token("text", value);
}

const HEADERS = ["cache-control", "etag", "www-authenticate"];
export function recording({ id, request }, answer) {
  const headers = Object.fromEntries(HEADERS.filter((name) => answer.headers.has(name))
    .map((name) => [name, name === "cache-control" ? answer.headers.get(name) : token(name, answer.headers.get(name))]));
  const body = answer.contentType === "application/json" ? scrub(answer.body) : answer.contentType === "text/html" ? "<html>" : answer.text ? token("text", answer.text) : "";
  return { id, request, response: { status: answer.status, contentType: answer.contentType, headers, body } };
}
