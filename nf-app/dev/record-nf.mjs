// Repeat the read-only recordings against a real NF and write scrubbed copies to compare with tests/fixtures/nf-real (#37).
//   NF_LIVE_URL=http://<nf> NF_LIVE_OWNER=<user>:<password> node nf-app/dev/record-nf.mjs [out folder, default ./nf-recordings]
// Reads only. Every name, tag, text, id and number the committed recordings do not already show is replaced; a field NF added since
// shows as key-<token>. Read a file before you commit it.
import fs from "node:fs";
import path from "node:path";
import { AUTH, LIVE, differences, readOnlyRecordings, recording, repeat, samplePoint } from "./nf-live.mjs";

if (!LIVE) {
  console.error("set NF_LIVE_URL (and NF_LIVE_OWNER when NF asks for a login)");
  process.exit(2);
}
const out = path.resolve(process.argv[2] || "nf-recordings");
fs.mkdirSync(out, { recursive: true });
const uuid = await samplePoint(AUTH.owner);
let changed = 0;
for (const known of readOnlyRecordings()) {
  const answer = await repeat(known, AUTH.owner, uuid);
  fs.writeFileSync(path.join(out, `${known.id}.json`), JSON.stringify(recording(known, answer), null, 1) + "\n");
  const diff = differences(answer, known);
  if (diff.length) changed += 1;
  console.log(`${diff.length ? "DIFFERS" : "same   "} ${known.id}${diff.map((line) => `\n          ${line}`).join("")}`);
}
console.log(`${changed} answers differ from the committed recordings`);
