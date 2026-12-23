// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// node:sqlite prints an "experimental" warning on some Node versions; it would pollute hook output.
const emitWarning = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  if (/SQLite/i.test(String((warning && warning.message) || warning))) return;
  return emitWarning.call(process, warning, ...rest);
};

const clock = { now: () => Date.now() };

/** Neutral location shared by every platform, project and worktree on this computer. */
function home() {
  return process.env.MIL_AI_HOME || path.join(os.homedir(), ".mil-ai");
}

/** Orders and reports are private: other users of this computer must not read them. Windows already protects the home folder. */
function openHome() {
  if (process.platform !== "win32") process.umask(0o077);
  fs.mkdirSync(home(), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32" && !process.env.MIL_AI_HOME) fs.chmodSync(home(), 0o700);
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readJson(name, fallback) {
  const file = path.join(home(), name);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error(`${file} is not valid JSON (${error.message}). Fix or delete it.`);
  }
}

/** Replaces a JSON file in one step, so a reader never sees half a file. */
function writeJson(name, value) {
  const file = path.join(home(), name);
  const temporary = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n");
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(temporary, file);
      return;
    } catch (error) {
      // Windows refuses to replace a file that another process is reading at this instant.
      if (attempt >= 50 || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) {
        fs.rmSync(temporary, { force: true });
        throw error;
      }
      sleep(20);
    }
  }
}

const SCHEMA = `
CREATE TABLE agents (
  code TEXT PRIMARY KEY, key TEXT UNIQUE, platform TEXT NOT NULL, session TEXT NOT NULL,
  kind TEXT NOT NULL, level INTEGER NOT NULL, depth INTEGER NOT NULL, superior TEXT,
  order_id TEXT, call_id TEXT, type TEXT, goal TEXT, task TEXT, order_text TEXT,
  max_sub INTEGER NOT NULL, top_level INTEGER, status TEXT NOT NULL,
  corrections INTEGER NOT NULL DEFAULT 0, nags INTEGER NOT NULL DEFAULT 0,
  report TEXT, outcome TEXT, problems TEXT, problems_open INTEGER NOT NULL DEFAULT 0,
  judgment TEXT, announced INTEGER NOT NULL DEFAULT 0, project TEXT,
  created INTEGER NOT NULL, started INTEGER, ended INTEGER
);
CREATE INDEX agents_session ON agents(session, status);
CREATE INDEX agents_superior ON agents(superior);
CREATE TABLE tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT, resource TEXT NOT NULL, owner TEXT NOT NULL,
  kind TEXT NOT NULL, state TEXT NOT NULL, since INTEGER NOT NULL, expires INTEGER
);
CREATE UNIQUE INDEX tickets_one_turn ON tickets(resource) WHERE state <> 'waiting';
CREATE UNIQUE INDEX tickets_one_each ON tickets(resource, owner);
CREATE TABLE operations (
  call_id TEXT NOT NULL, ticket INTEGER NOT NULL, started INTEGER NOT NULL, PRIMARY KEY (call_id, ticket)
);
CREATE TABLE uncertain (resource TEXT PRIMARY KEY, note TEXT NOT NULL);
CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL, recipient TEXT NOT NULL,
  body TEXT NOT NULL, at INTEGER NOT NULL, read INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE commands (code TEXT PRIMARY KEY, general TEXT NOT NULL);
CREATE TABLE log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, event TEXT NOT NULL,
  agent TEXT, subject TEXT, detail TEXT
);
`;

/** Applied in order, each once. Add new ones at the end; never edit an old one. */
const CHANGES = [SCHEMA, "ALTER TABLE agents ADD COLUMN briefed INTEGER NOT NULL DEFAULT 0",
  "CREATE TABLE children (child TEXT PRIMARY KEY, session TEXT NOT NULL)"];

function busy(error) {
  return /database is locked|SQLITE_BUSY|database table is locked/i.test(error.message);
}

function open() {
  const { DatabaseSync } = require("node:sqlite");
  openHome();
  const db = new DatabaseSync(path.join(home(), "register.db"));
  db.exec("PRAGMA busy_timeout = 8000");
  for (let attempt = 0; ; attempt++) {
    try {
      if (db.prepare("PRAGMA journal_mode").get().journal_mode !== "wal") db.exec("PRAGMA journal_mode = WAL");
      break;
    } catch (error) {
      // Changing the journal mode does not honour busy_timeout.
      if (!busy(error) || attempt >= 200) throw error;
      sleep(20);
    }
  }
  db.exec("PRAGMA synchronous = NORMAL");

  const statements = new Map();
  const prepare = (sql) => {
    if (!statements.has(sql)) statements.set(sql, db.prepare(sql));
    return statements.get(sql);
  };
  let inside = false;
  const store = {
    get: (sql, ...args) => prepare(sql).get(...args),
    all: (sql, ...args) => prepare(sql).all(...args),
    run: (sql, ...args) => prepare(sql).run(...args),
    /** Runs fn while holding the only write lock: two processes can never interleave here. */
    tx(fn) {
      if (inside) return fn();
      db.exec("BEGIN IMMEDIATE");
      inside = true;
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      } finally {
        inside = false;
      }
    },
    log(event, agent, subject, detail) {
      store.run("INSERT INTO log (at, event, agent, subject, detail) VALUES (?, ?, ?, ?, ?)",
        clock.now(), event, agent || null, subject || null, detail || null);
    },
    close: () => db.close(),
  };
  const version = () => db.prepare("PRAGMA user_version").get().user_version;
  if (version() < CHANGES.length) {
    store.tx(() => {
      for (let next = version(); next < CHANGES.length; next++) db.exec(CHANGES[next]);
      db.exec(`PRAGMA user_version = ${CHANGES.length}`);
    });
  }
  return store;
}

module.exports = { clock, home, open, readJson, sleep, writeJson };
