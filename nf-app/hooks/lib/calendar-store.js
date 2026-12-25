'use strict';
/**
 * Saved occupancy calendars of a DuckDB site (rule id OCC-CALENDAR), one file next to the Parquet history:
 *
 *   <parquetDir>/calendars.json   { version: 1, sites: { <site id>: [{ revision, parameters, created_at, created_by }] } }
 *
 * DuckDB has no fdd.rule_config, so the calendar lives where the hooks already keep their history. The functions have the
 * names and answers of timescale.js, so the tuning hook handles a calendar the same way on both engines: every save is a new
 * revision, the newest is active, and a save that expects an older revision is refused. The page never writes the file; it
 * asks the tuning hook, which needs a login.
 */
const fs = require('fs');
const path = require('path');
const engineBuild = require('./engine-build.js');
const { RULE_ID } = require('../../static/occupancy.js');

const KEEP = 50;             // revisions kept per site
const LOCK_WAIT_MS = 5000;   // a save takes milliseconds; a lock this old was left by a process that died

/** @param {string} dir */
function calendarStore(dir) {
  const file = path.join(dir, 'calendars.json');

  /** @returns {Record<string, any[]>} */
  function read() {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
      if (/** @type {any} */ (e).code === 'ENOENT') return {};
      throw e;
    }
    let doc = null;
    try { doc = JSON.parse(text); } catch (e) { /* reported below */ }
    // never treat a damaged file as empty: the next save would overwrite every site's calendar
    if (!doc || doc.version !== 1 || !doc.sites || typeof doc.sites !== 'object' || Array.isArray(doc.sites) || !Object.values(doc.sites).every(Array.isArray)) throw new Error('the saved calendars (calendars.json next to the DuckDB history) cannot be read');
    return doc.sites;
  }

  /** What a building operator can act on, with the system's own text after it. */
  function readable(/** @type {any} */ e) {
    const why = /** @type {Record<string, string>} */ ({ EACCES: 'is read-only for the app', EROFS: 'is read-only for the app', ENOSPC: 'has no space left' })[e && e.code];
    return why ? Object.assign(new Error(`the folder of the DuckDB history ${why} (${e.code})`), { code: e.code }) : e;
  }

  /** Two waiting saves can both see the old lock. Rename takes it for one of them; a fresh lock taken by mistake goes back. */
  function dropStale(/** @type {string} */ lock) {
    const mine = `${lock}.${process.pid}.${Math.random().toString(36).slice(2)}`;
    try { fs.renameSync(lock, mine); } catch (gone) { return; }
    if (Date.now() - fs.statSync(mine).mtimeMs <= LOCK_WAIT_MS) { try { fs.linkSync(mine, lock); } catch (taken) { /* a newer save holds it */ } }
    fs.rmSync(mine, { force: true });
  }

  async function locked(/** @type {() => number} */ work) {
    fs.mkdirSync(dir, { recursive: true });
    const lock = `${file}.lock`;
    const giveUp = Date.now() + 2 * LOCK_WAIT_MS;
    for (;;) {
      try { fs.closeSync(fs.openSync(lock, 'wx')); break; } catch (e) {
        if (/** @type {any} */ (e).code !== 'EEXIST') throw readable(e);
        let age = 0;
        try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch (gone) { continue; }
        if (age > LOCK_WAIT_MS) { dropStale(lock); continue; }
        if (Date.now() > giveUp) throw new Error('another save is in progress; retry');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    try { return work(); } catch (e) { throw readable(e); } finally { fs.rmSync(lock, { force: true }); }
  }

  const own = (/** @type {Record<string, any[]>} */ sites, /** @type {string} */ siteId) => (Object.hasOwn(sites, siteId) ? sites[siteId] : []);
  const row = (/** @type {string} */ siteId, /** @type {any} */ r) => ({ site_id: siteId, rule_id: RULE_ID, scope_key: 'site', revision: r.revision, parameters: r.parameters });

  return {
    /** The active document of every site (or of one). */
    async activeRuleConfigs(/** @type {any} */ _client, { siteId = null } = {}) {
      const sites = read();
      return Object.keys(sites).filter((id) => (siteId == null || id === siteId) && sites[id].length).map((id) => row(id, sites[id][sites[id].length - 1]));
    },
    async ruleConfigHistory(/** @type {any} */ _client, /** @type {string} */ siteId, /** @type {string} */ _rule, /** @type {string} */ _scope, limit = 50) {
      const list = own(read(), siteId);
      return list.map((r, i) => ({ ...r, active: i === list.length - 1 })).reverse().slice(0, limit);
    },
    async ruleConfigRevision(/** @type {any} */ _client, /** @type {string} */ siteId, /** @type {string} */ _rule, /** @type {string} */ _scope, /** @type {number} */ revision) {
      const found = own(read(), siteId).find((r) => r.revision === revision);
      return found ? found.parameters : null;
    },
    async appendRuleConfigRevision(/** @type {any} */ _client, /** @type {any} */ { siteId, parameters, createdBy, expectedRevision = null }) {
      return locked(() => {
        const sites = read();
        const list = own(sites, siteId);
        const current = list.length ? list[list.length - 1].revision : 0;
        if (expectedRevision != null && expectedRevision !== current) {
          const err = /** @type {any} */ (new Error(`revision conflict on ${RULE_ID} (site): active revision is ${current}, expected ${expectedRevision}; reload and retry`));
          err.code = 'revision_conflict';
          err.activeRevision = current;
          throw err;
        }
        const revision = current + 1;
        const next = [...list, { revision, parameters, created_at: new Date().toISOString(), created_by: String(createdBy || 'open-fdd') }].slice(-KEEP);
        const tmp = `${file}.${process.pid}.partial`;
        // fromEntries, not an assignment: a site may be called "__proto__"
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, sites: Object.fromEntries([...Object.entries(sites).filter(([id]) => id !== siteId), [siteId, next]]) }));
        fs.renameSync(tmp, file);
        return revision;
      });
    },
  };
}

/** The store of this app, or null when its calendars are in TimescaleDB. */
function storeOf(/** @type {any} */ config) {
  return engineBuild.resolvedEngineId(config) === 'duckdb' ? calendarStore(engineBuild.parquetDirOf(config || {})) : null;
}

module.exports = { calendarStore, storeOf };
