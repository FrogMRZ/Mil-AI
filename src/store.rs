// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.

use crate::util::{broken, Fail, Res};
use rusqlite::{types::ToSql, Connection, Row};
use serde_json::{json, Value};
use std::cell::Cell;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const SCHEMA: &str = "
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
";

/// Applied in order, each once. Add new ones at the end; never edit an old one: the register is
/// shared with every other version of Mil-AI on this computer.
const CHANGES: [&str; 3] = [
    SCHEMA,
    "ALTER TABLE agents ADD COLUMN briefed INTEGER NOT NULL DEFAULT 0",
    "CREATE TABLE children (child TEXT PRIMARY KEY, session TEXT NOT NULL)",
];

/// Neutral location shared by every platform, project and worktree on this computer.
pub fn home() -> Res<PathBuf> {
    let set = |name: &str| std::env::var(name).ok().filter(|value| !value.is_empty());
    if let Some(own) = set("MIL_AI_HOME") {
        return Ok(PathBuf::from(own));
    }
    match set(if cfg!(windows) { "USERPROFILE" } else { "HOME" }) {
        Some(user) => Ok(PathBuf::from(user).join(".mil-ai")),
        None => broken("The home folder is unknown. Set MIL_AI_HOME."),
    }
}

/// Orders and reports are private: other users of this computer must not read them. Windows already protects the home folder.
pub fn private_folder(folder: &Path) -> Res<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    Ok(builder.create(folder)?)
}

pub fn private_file(file: &Path, content: &[u8]) -> Res<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    Ok(std::io::Write::write_all(&mut options.open(file)?, content)?)
}

pub fn read_json(name: &str) -> Res<Value> {
    let file = home()?.join(name);
    let text = match std::fs::read_to_string(&file) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(json!({})),
        Err(error) => return broken(format!("{}: {error}", file.display())),
    };
    serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .map_err(|error| Fail::Broken(format!("{} is not valid JSON ({error}). Fix or delete it.", file.display())))
}

/// Replaces a JSON file in one step, so a reader never sees half a file.
pub fn write_json(name: &str, value: &Value) -> Res<()> {
    let file = home()?.join(name);
    let temporary = home()?.join(format!("{name}.{}.tmp", std::process::id()));
    private_file(&temporary, (serde_json::to_string_pretty(value)? + "\n").as_bytes())?;
    let mut attempt = 0;
    loop {
        match std::fs::rename(&temporary, &file) {
            Ok(()) => return Ok(()),
            // Windows refuses to replace a file that another process is reading at this instant.
            Err(_) if attempt < 50 => std::thread::sleep(Duration::from_millis(20)),
            Err(error) => {
                let _ = std::fs::remove_file(&temporary);
                return Err(error.into());
            }
        }
        attempt += 1;
    }
}

pub struct Store {
    db: Connection,
    inside: Cell<bool>,
    /// Set only by tests that move time by hand.
    pub clock: Cell<Option<i64>>,
}

impl Store {
    pub fn open() -> Res<Store> {
        Store::open_in(&home()?)
    }

    #[cfg(test)]
    pub fn in_memory() -> Store {
        Store::start(Connection::open_in_memory().expect("memory")).expect("register")
    }

    fn open_in(folder: &Path) -> Res<Store> {
        private_folder(folder)?;
        let file = folder.join("register.db");
        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            if std::env::var("MIL_AI_HOME").map_or(true, |own| own.is_empty()) {
                std::fs::set_permissions(folder, std::fs::Permissions::from_mode(0o700))?;
            }
            // SQLite gives its other files the permissions of this one.
            std::fs::OpenOptions::new().append(true).create(true).mode(0o600).open(&file)?;
        }
        Store::start(Connection::open(file)?)
    }

    fn start(db: Connection) -> Res<Store> {
        db.busy_timeout(Duration::from_millis(8000))?;
        let mut attempt = 0;
        loop {
            let mode: rusqlite::Result<String> = db.query_row("PRAGMA journal_mode", [], |row| row.get(0)).and_then(|mode: String| {
                if mode == "wal" { Ok(mode) } else { db.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0)) }
            });
            match mode {
                Ok(_) => break,
                // Changing the journal mode does not honour the busy timeout.
                Err(error) if attempt < 200 && error.to_string().contains("locked") => std::thread::sleep(Duration::from_millis(20)),
                Err(error) => return Err(error.into()),
            }
            attempt += 1;
        }
        db.execute_batch("PRAGMA synchronous = NORMAL")?;
        let store = Store { db, inside: Cell::new(false), clock: Cell::new(None) };
        if store.version()? < CHANGES.len() {
            store.tx(|| {
                for change in &CHANGES[store.version()?.min(CHANGES.len())..] {
                    store.db.execute_batch(change)?;
                }
                Ok(store.db.execute_batch(&format!("PRAGMA user_version = {}", CHANGES.len()))?)
            })?;
        }
        Ok(store)
    }

    fn version(&self) -> Res<usize> {
        Ok(self.db.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))? as usize)
    }

    pub fn now(&self) -> i64 {
        self.clock.get().unwrap_or_else(|| SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |passed| passed.as_millis() as i64))
    }

    pub fn all<T>(&self, sql: &str, args: &[&dyn ToSql], read: impl FnMut(&Row) -> rusqlite::Result<T>) -> Res<Vec<T>> {
        let mut statement = self.db.prepare_cached(sql)?;
        let rows = statement.query_map(args, read)?.collect::<rusqlite::Result<Vec<T>>>()?;
        Ok(rows)
    }

    pub fn get<T>(&self, sql: &str, args: &[&dyn ToSql], read: impl FnMut(&Row) -> rusqlite::Result<T>) -> Res<Option<T>> {
        Ok(self.all(sql, args, read)?.into_iter().next())
    }

    pub fn exists(&self, sql: &str, args: &[&dyn ToSql]) -> Res<bool> {
        Ok(self.db.prepare_cached(sql)?.exists(args)?)
    }

    pub fn count(&self, sql: &str, args: &[&dyn ToSql]) -> Res<i64> {
        Ok(self.db.prepare_cached(sql)?.query_row(args, |row| row.get(0))?)
    }

    pub fn run(&self, sql: &str, args: &[&dyn ToSql]) -> Res<()> {
        self.db.prepare_cached(sql)?.execute(args)?;
        Ok(())
    }

    /// Runs the work while holding the only write lock: two processes can never interleave here.
    /// Any failure, a refusal included, undoes everything.
    pub fn tx<T>(&self, work: impl FnOnce() -> Res<T>) -> Res<T> {
        if self.inside.get() {
            return work();
        }
        self.db.execute_batch("BEGIN IMMEDIATE")?;
        self.inside.set(true);
        let result = work().and_then(|value| self.db.execute_batch("COMMIT").map(|()| value).map_err(Fail::from));
        if result.is_err() {
            let _ = self.db.execute_batch("ROLLBACK");
        }
        self.inside.set(false);
        result
    }

    pub fn log(&self, event: &str, agent: &str, subject: &str, detail: &str) -> Res<()> {
        let filled = |text: &str| Some(text.to_string()).filter(|item| !item.is_empty());
        self.run("INSERT INTO log (at, event, agent, subject, detail) VALUES (?, ?, ?, ?, ?)",
            &[&self.now(), &event, &filled(agent), &filled(subject), &filled(detail)])
    }

    pub fn message(&self, sender: &str, recipient: &str, body: &str) -> Res<()> {
        self.run("INSERT INTO messages (sender, recipient, body, at) VALUES (?, ?, ?, ?)", &[&sender, &recipient, &body, &self.now()])
    }

    pub fn random(&self, bytes: i64) -> Res<String> {
        Ok(self.db.query_row("SELECT lower(hex(randomblob(?)))", [bytes], |row| row.get(0))?)
    }

    /// A moment as text; "localtime" or "utc" decides the time zone.
    pub fn time(&self, format: &str, moment: i64, local: bool) -> Res<String> {
        let sql = if local { "SELECT strftime(?, ? / 1000, 'unixepoch', 'localtime')" } else { "SELECT strftime(?, ? / 1000, 'unixepoch')" };
        Ok(self.db.query_row(sql, rusqlite::params![format, moment], |row| row.get(0))?)
    }

    pub fn iso(&self, moment: i64) -> Res<String> {
        Ok(format!("{}.{:03}Z", self.time("%Y-%m-%dT%H:%M:%S", moment, false)?, moment % 1000))
    }
}
