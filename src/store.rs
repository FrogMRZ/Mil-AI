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
        // A data folder that is not a folder is explained by whoever opens the register.
        Err(error) if matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => return Ok(json!({})),
        Err(error) => return broken(format!("{}: {error}", file.display())),
    };
    let value: Value = serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .map_err(|error| Fail::InFile(file.clone(), format!("{} is not valid JSON ({error}). Correct or delete it.", file.display())))?;
    if !value.is_object() {
        return Err(Fail::InFile(file.clone(), format!("{} must contain an object: {{ ... }}. Correct or delete it.", file.display())));
    }
    Ok(value)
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

const DAY_MS: i64 = 86_400_000;

fn damaged(error: &Fail) -> bool {
    let text = error.to_string();
    text.contains("file is not a database") || text.contains("database disk image is malformed")
}

/// Whoever opens the register at the instant it is replaced may not write to it: opening it again is enough.
fn replaced(error: &Fail) -> bool {
    error.to_string().contains("attempt to write a readonly database")
}

/// Errors that repairing() solves: nobody else should handle them.
pub fn repairable(error: &Fail) -> bool {
    damaged(error) || replaced(error)
}

/// Runs the work. If the register turns out to be damaged, puts it aside and runs it again with a new one.
pub fn repairing<T>(mut work: impl FnMut() -> Res<T>) -> Res<T> {
    let mut repaired = false;
    let mut attempt = 0;
    loop {
        match work() {
            Err(error) if damaged(&error) && !repaired => {
                repaired = true;
                put_aside()?;
            }
            Err(error) if replaced(&error) && attempt < 20 => std::thread::sleep(Duration::from_millis(50)),
            other => return other,
        }
        attempt += 1;
    }
}

/// Only one process at a time gets here, and each checks again: another may have repaired the register already.
fn put_aside() -> Res<()> {
    let home = home()?;
    let lock = home.join("repair.lock");
    let mut attempt = 0;
    while let Err(error) = std::fs::create_dir(&lock) {
        // Windows denies access for an instant while another process is deleting the lock.
        if !matches!(error.kind(), std::io::ErrorKind::AlreadyExists | std::io::ErrorKind::PermissionDenied) {
            return Err(error.into());
        }
        let old = std::fs::metadata(&lock).and_then(|data| data.modified()).ok().and_then(|moment| moment.elapsed().ok()).is_some_and(|age| age.as_secs() > 30);
        if old {
            let _ = std::fs::remove_dir_all(&lock);
        } else if attempt >= 200 {
            return broken(format!("The register is damaged. Close every session, then delete {}.", home.join("register.db").display()));
        } else {
            std::thread::sleep(Duration::from_millis(50));
        }
        attempt += 1;
    }
    let result = replace_register(&home);
    let _ = std::fs::remove_dir_all(&lock);
    result
}

fn replace_register(home: &Path) -> Res<()> {
    let healthy = Store::open().and_then(|store| store.get("PRAGMA quick_check(1)", &[], |row| row.get::<_, String>(0)));
    match healthy {
        Ok(answer) if answer.as_deref() == Some("ok") => return Ok(()),
        Err(error) if !damaged(&error) => return Err(error),
        _ => {}
    }
    let moment = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |passed| passed.as_millis() as i64);
    let name = Store::start(Connection::open_in_memory()?)?.iso(moment)?.replace([':', '.'], "-");
    let folder = home.join("damaged").join(name);
    private_folder(&folder)?;
    // The new register is ready, with its note, before anyone can see it: no agent can enter it without being told.
    const NEW: &str = "register.new.db";
    for name in [NEW, "register.new.db-wal", "register.new.db-shm"] {
        let _ = std::fs::remove_file(home.join(name));
    }
    Store::open_in(home, NEW)?.log("register-replaced", "", &folder.to_string_lossy(), "")?;
    // The register goes last and in one step: until then, whoever stops halfway leaves it to be found damaged again.
    move_file(&home.join("register.db-wal"), &folder.join("register.db-wal"))?;
    move_file(&home.join("register.db-shm"), &folder.join("register.db-shm"))?;
    std::fs::copy(home.join("register.db"), folder.join("register.db"))?;
    move_file(&home.join(NEW), &home.join("register.db"))
}

fn move_file(from: &Path, to: &Path) -> Res<()> {
    let mut attempt = 0;
    while let Err(error) = std::fs::rename(from, to) {
        if error.kind() == std::io::ErrorKind::NotFound {
            break;
        }
        if attempt >= 60 {
            return broken(format!("The register is damaged and another program is using it. Close every session, then delete {}.", home()?.join("register.db").display()));
        }
        attempt += 1;
        std::thread::sleep(Duration::from_millis(50));
    }
    Ok(())
}

pub struct Store {
    db: Connection,
    inside: Cell<bool>,
    /// Set only by tests that move time by hand.
    pub clock: Cell<Option<i64>>,
}

impl Store {
    pub fn open() -> Res<Store> {
        Store::open_in(&home()?, "register.db")
    }

    #[cfg(test)]
    pub fn in_memory() -> Store {
        Store::start(Connection::open_in_memory().expect("memory")).expect("register")
    }

    fn open_in(folder: &Path, name: &str) -> Res<Store> {
        private_folder(folder).map_err(|error| Fail::Broken(format!("The data folder {} cannot be used ({error}).", folder.display())))?;
        let file = folder.join(name);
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

    /// Once a day, deletes what is older than the days to keep: whole sessions, never part of one. A session with something
    /// unfinished is kept three times as long, counted from its last trace: it may have ended without telling anyone.
    pub fn tidy(&self, keep_days: f64) -> Res<()> {
        let now = self.now();
        let last = self.get("SELECT MAX(at) FROM log WHERE event = 'cleanup'", &[], |row| row.get::<_, Option<i64>>(0))?.flatten();
        if keep_days == 0.0 || last.is_some_and(|last| now - last < DAY_MS) {
            return Ok(());
        }
        let kept = (keep_days * DAY_MS as f64) as i64;
        let limit = now - kept;
        // Deleted text is overwritten, not only forgotten.
        self.get("PRAGMA secure_delete = ON", &[], |_| Ok(()))?;
        self.tx(|| {
            self.run("CREATE TEMP TABLE old AS SELECT code, session FROM agents WHERE (platform, session) IN (
                SELECT a.platform, a.session FROM agents a LEFT JOIN (SELECT agent, MAX(at) AS at FROM log GROUP BY agent) l ON l.agent = a.code
                GROUP BY a.platform, a.session
                HAVING MAX(MAX(a.created, COALESCE(a.started, 0), COALESCE(a.ended, 0), COALESCE(l.at, 0)))
                    < CASE WHEN SUM(a.status IN ('pending', 'active', 'reported', 'correcting')) > 0 THEN ? ELSE ? END)", &[&(now - 3 * kept), &limit])?;
            self.run("DELETE FROM operations WHERE ticket IN (SELECT id FROM tickets WHERE owner IN (SELECT code FROM old))", &[])?;
            self.run("DELETE FROM tickets WHERE owner IN (SELECT code FROM old)", &[])?;
            self.run("DELETE FROM messages WHERE recipient IN (SELECT code FROM old) OR (read = 1 AND at < ?)", &[&limit])?;
            self.run("DELETE FROM commands WHERE general IN (SELECT code FROM old)", &[])?;
            self.run("DELETE FROM children WHERE session IN (SELECT session FROM old)", &[])?;
            self.run("DELETE FROM agents WHERE code IN (SELECT code FROM old)", &[])?;
            self.run("DROP TABLE old", &[])?;
            // The traces of unfinished sessions say how long ago they were alive.
            self.run("DELETE FROM log WHERE at < ? AND (agent IS NULL OR agent NOT IN (SELECT code FROM agents))", &[&limit])?;
            self.run("DELETE FROM log WHERE at < ? AND agent IN (SELECT code FROM agents WHERE session NOT IN (
                SELECT session FROM agents WHERE status IN ('pending', 'active', 'reported', 'correcting')))", &[&limit])?;
            self.log("cleanup", "", "", "")
        })?;
        for item in std::fs::read_dir(home()?.join("damaged")).into_iter().flatten().flatten() {
            let age = item.metadata().and_then(|data| data.modified()).ok().and_then(|moment| moment.elapsed().ok());
            if age.is_some_and(|age| age.as_millis() as i64 > kept) {
                let _ = std::fs::remove_dir_all(item.path());
            }
        }
        Ok(())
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
