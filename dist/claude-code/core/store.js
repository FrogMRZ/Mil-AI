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

/** An error solved by correcting one file, which the agent may do itself. */
class FileError extends Error {
  constructor(file, message) {
    super(message);
    this.file = file;
  }
}

function readJson(name, fallback) {
  const file = path.join(home(), name);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    // A data folder that is not a folder is explained by whoever opens the register.
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return fallback;
    throw error;
  }
  let value;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new FileError(file, `${file} is not valid JSON (${error.message}). Correct or delete it.`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new FileError(file, `${file} must contain an object: { ... }. Correct or delete it.`);
  return value;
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

function open(name = "register.db") {
  const { DatabaseSync } = require("node:sqlite");
  try {
    openHome();
  } catch (error) {
    throw new Error(`The data folder ${home()} cannot be used (${error.message}).`);
  }
  const db = new DatabaseSync(path.join(home(), name));
  try {
    return prepareStore(db);
  } catch (error) {
    // Left open, the file could not be moved on Windows.
    db.close();
    throw error;
  }
}

function prepareStore(db) {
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

const damaged = (error) => /file is not a database|database disk image is malformed/i.test(error.message);

/** Whoever opens the register at the instant it is replaced may not write to it: opening it again is enough. */
const replaced = (error) => /attempt to write a readonly database/i.test(error.message);

/** Errors that repairing() solves: nobody else should handle them. */
const repairable = (error) => damaged(error) || replaced(error);

/** Runs fn. If the register turns out to be damaged, puts it aside and runs fn again with a new one. */
function repairing(fn) {
  let repaired = false;
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (error) {
      if (damaged(error) && !repaired) {
        repaired = true;
        putAside();
      } else if (replaced(error) && attempt < 20) sleep(50);
      else throw error;
    }
  }
}

/** Only one process at a time gets here, and each checks again: another may have repaired the register already. */
function putAside() {
  const lock = path.join(home(), "repair.lock");
  for (let attempt = 0; ; attempt++) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (error) {
      // Windows denies access for an instant while another process is deleting the lock.
      if (!["EEXIST", "EPERM", "EACCES"].includes(error.code)) throw error;
      const stat = fs.statSync(lock, { throwIfNoEntry: false });
      if (stat && Date.now() - stat.mtimeMs > 30000) fs.rmSync(lock, { recursive: true, force: true });
      else if (attempt >= 200) throw new Error(`The register is damaged. Close every session, then delete ${path.join(home(), "register.db")}.`);
      else sleep(50);
    }
  }
  try {
    if (healthy()) return;
    const folder = path.join(home(), "damaged", new Date(clock.now()).toISOString().replace(/[:.]/g, "-"));
    fs.mkdirSync(folder, { recursive: true });
    // The new register is ready, with its note, before anyone can see it: no agent can enter it without being told.
    const fresh = "register.new.db";
    for (const name of [fresh, `${fresh}-wal`, `${fresh}-shm`]) fs.rmSync(path.join(home(), name), { force: true });
    const store = open(fresh);
    store.log("register-replaced", null, folder);
    store.close();
    // The register goes last and in one step: until then, whoever stops halfway leaves it to be found damaged again.
    for (const name of ["register.db-wal", "register.db-shm"]) move(path.join(home(), name), path.join(folder, name));
    fs.copyFileSync(path.join(home(), "register.db"), path.join(folder, "register.db"));
    move(path.join(home(), fresh), path.join(home(), "register.db"));
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

function healthy() {
  let store;
  try {
    store = open();
    return store.get("PRAGMA quick_check(1)").quick_check === "ok";
  } catch (error) {
    if (damaged(error)) return false;
    throw error;
  } finally {
    if (store) store.close();
  }
}

function move(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (error.code === "ENOENT") return;
      if (attempt >= 60) throw new Error(`The register is damaged and another program is using it. Close every session, then delete ${path.join(home(), "register.db")}.`);
      sleep(50);
    }
  }
}

module.exports = { FileError, clock, home, open, readJson, repairable, repairing, sleep, writeJson };
