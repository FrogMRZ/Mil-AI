// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { clock, home } = require("./store");

const DAY = 86400000;

/**
 * Once a day, deletes what is older than the days to keep: whole sessions, never part of one. A session with something
 * unfinished is kept three times as long, counted from its last trace: it may have ended without telling anyone.
 */
function tidy(store, keepDays) {
  const now = clock.now();
  const last = store.get("SELECT MAX(at) AS at FROM log WHERE event = 'cleanup'").at;
  if (!keepDays || (last && now - last < DAY)) return;
  const limit = now - keepDays * DAY;
  // Deleted text is overwritten, not only forgotten.
  store.get("PRAGMA secure_delete = ON");
  store.tx(() => {
    store.run(`CREATE TEMP TABLE old AS SELECT code, session FROM agents WHERE (platform, session) IN (
      SELECT a.platform, a.session FROM agents a LEFT JOIN (SELECT agent, MAX(at) AS at FROM log GROUP BY agent) l ON l.agent = a.code
      GROUP BY a.platform, a.session
      HAVING MAX(MAX(a.created, COALESCE(a.started, 0), COALESCE(a.ended, 0), COALESCE(l.at, 0)))
        < CASE WHEN SUM(a.status IN ('pending', 'active', 'reported', 'correcting')) > 0 THEN ? ELSE ? END)`, now - 3 * keepDays * DAY, limit);
    store.run("DELETE FROM operations WHERE ticket IN (SELECT id FROM tickets WHERE owner IN (SELECT code FROM old))");
    store.run("DELETE FROM tickets WHERE owner IN (SELECT code FROM old)");
    store.run("DELETE FROM messages WHERE recipient IN (SELECT code FROM old) OR (read = 1 AND at < ?)", limit);
    store.run("DELETE FROM commands WHERE general IN (SELECT code FROM old)");
    store.run("DELETE FROM children WHERE session IN (SELECT session FROM old)");
    store.run("DELETE FROM agents WHERE code IN (SELECT code FROM old)");
    store.run("DROP TABLE old");
    // The traces of unfinished sessions say how long ago they were alive.
    store.run("DELETE FROM log WHERE at < ? AND (agent IS NULL OR agent NOT IN (SELECT code FROM agents))", limit);
    store.run(`DELETE FROM log WHERE at < ? AND agent IN (SELECT code FROM agents WHERE session NOT IN (
      SELECT session FROM agents WHERE status IN ('pending', 'active', 'reported', 'correcting')))`, limit);
    store.log("cleanup");
  });
  const folder = path.join(home(), "damaged");
  for (const name of fs.existsSync(folder) ? fs.readdirSync(folder) : []) {
    const file = path.join(folder, name);
    if (fs.statSync(file).mtimeMs < limit) fs.rmSync(file, { recursive: true, force: true });
  }
}

module.exports = { tidy };
