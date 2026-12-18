// Optional real hook execution for nf-app/dev/mock-nf.mjs (--execute / MOCK_EXECUTE=1).
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** Minimal NF SDK that proxies read/write API calls to the mock's own HTTP surface. */
export function mockSdk(base, log) {
  const events = log || [];
  return {
    logEvent: (message) => { events.push(String(message)); },
    async http(method, p, body) {
      const init = { method, headers: body === undefined ? {} : { "Content-Type": "application/json" } };
      if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
      const r = await fetch(base + p, init);
      const text = await r.text();
      const ct = (r.headers.get("content-type") || "").split(";")[0];
      if (!r.ok) throw new Error(`${method} ${p} -> HTTP ${r.status}${text ? `: ${text.slice(0, 200)}` : ""}`);
      if (!text) return {};
      if (ct === "application/json") return JSON.parse(text);
      return text;
    },
  };
}

function optionsObject(opts = []) {
  const out = {};
  for (const o of opts || []) {
    const val = o.value || {};
    out[o.name] = val.string ?? val.number ?? val.boolean ?? val;
  }
  return out;
}

/** Run a real hook module's handle() against the mock. */
export async function executeHook({ base, hookId, args, options, nfAppDir }) {
  const hookPath = path.join(nfAppDir, "hooks", `${hookId}.js`);
  if (!fs.existsSync(hookPath)) throw new Error(`hook file missing: ${hookId}`);
  const mod = require(hookPath);
  const log = [];
  const sdk = mockSdk(base, log);
  const config = optionsObject(options);
  const ctx = { sdk, args: args || {}, config };
  if (typeof mod.handle === "function") await mod.handle(ctx);
  else if (typeof mod === "function") await mod(ctx);
  else throw new Error(`hook ${hookId} exports no handle()`);
  return log;
}

export function hookAppDir(here) {
  return path.join(here, "..");
}