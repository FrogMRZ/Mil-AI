// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.

use regex::Regex;
use serde_json::{Map, Value};
use std::cell::RefCell;
use std::collections::HashMap;
use std::fmt;
use std::path::{Component, Path, PathBuf};

/// Why something did not happen.
#[derive(Debug, Clone)]
pub enum Fail {
    /// A rule said no. The text is for whoever asked.
    Refused(String),
    /// Something broke.
    Broken(String),
    /// An error solved by correcting one file, which the agent may do itself.
    InFile(PathBuf, String),
}

pub type Res<T> = Result<T, Fail>;

impl fmt::Display for Fail {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Fail::Refused(text) | Fail::Broken(text) | Fail::InFile(_, text) => out.write_str(text),
        }
    }
}

macro_rules! broken_from {
    ($($kind:ty),*) => { $(impl From<$kind> for Fail { fn from(error: $kind) -> Self { Fail::Broken(error.to_string()) } })* };
}
broken_from!(rusqlite::Error, serde_json::Error, std::io::Error, regex::Error);

pub fn refuse<T>(text: impl Into<String>) -> Res<T> {
    Err(Fail::Refused(text.into()))
}

pub fn broken<T>(text: impl Into<String>) -> Res<T> {
    Err(Fail::Broken(text.into()))
}

thread_local! {
    static PATTERNS: RefCell<HashMap<String, Regex>> = RefCell::default();
}

/// A pattern written in this program, which is known to be valid. Compiling one is slow, so each is kept.
pub fn re(pattern: &str) -> Regex {
    PATTERNS.with_borrow_mut(|known| {
        if let Some(ready) = known.get(pattern) {
            return ready.clone();
        }
        let ready = Regex::new(pattern).expect("built-in pattern");
        known.insert(pattern.to_string(), ready.clone());
        ready
    })
}

pub fn clip(text: &str, length: usize) -> String {
    text.chars().take(length).collect()
}

// What one agent writes is read by others. It must never look like a notice of Mil-AI, nor give orders to a terminal.

/// Text without the invisible characters that move the cursor, change colours or reverse the reading order.
pub fn clean(text: &str) -> String {
    text.replace("\r\n", "\n").chars().filter_map(|item| match item {
        '\r' | '\u{b}' | '\u{c}' | '\u{85}' | '\u{2028}' | '\u{2029}' => Some('\n'),
        '\n' | '\t' => Some(item),
        '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' => None,
        _ => (!item.is_control()).then_some(item),
    }).collect()
}

/// The mark of Mil-AI's own notices belongs only to them.
pub fn unsigned(text: &str) -> String {
    re(r"(?i)\[\s*mil-ai\s*\]").replace_all(&clean(text), "(mil-ai)").into_owned()
}

pub fn one_line(text: &str) -> String {
    unsigned(text).split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Several lines of an agent's text, each marked as its own.
pub fn quote(text: &str) -> String {
    unsigned(text).split('\n').map(|line| format!("> {line}")).collect::<Vec<_>>().join("\n")
}

/// Refuses a name for a resource or a tool that is not plain: it is shown to other agents, inside commands too.
pub fn plain_name(name: &str) -> Res<&str> {
    if name != one_line(name) || name.chars().count() > 300 {
        return refuse("A name must be one short line of plain text.");
    }
    if !name.starts_with("file:") && name.contains(['"', '$', '`']) {
        return refuse("A name cannot contain quotes, dollar signs or backticks.");
    }
    Ok(name)
}

/// The text under a key, or "" when it is missing or not text.
pub fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

pub fn some_text(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).filter(|item| !item.is_empty()).map(str::to_string)
}

pub fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::Number(number)) => number.as_f64() != Some(0.0),
        Some(Value::String(text)) => !text.is_empty(),
        Some(_) => true,
    }
}

pub fn object(pairs: Vec<(&str, Value)>) -> Value {
    Value::Object(pairs.into_iter().map(|(key, value)| (key.to_string(), value)).collect::<Map<_, _>>())
}

/// A copy of a tool's arguments with one of them replaced.
pub fn with(value: &Value, key: &str, new: &str) -> Value {
    let mut map = value.as_object().cloned().unwrap_or_default();
    map.insert(key.to_string(), Value::String(new.to_string()));
    Value::Object(map)
}

/// An absolute path without "." and "..", whether or not it exists.
pub fn resolve(base: &str, path: &str) -> PathBuf {
    let start = std::path::absolute(base).unwrap_or_else(|_| PathBuf::from(base));
    let mut full = PathBuf::new();
    for part in start.join(path).components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                full.pop();
            }
            other => full.push(other),
        }
    }
    full
}

/// Windows also writes C:\x as \\?\C:\x, and \\server\share as \\?\UNC\server\share.
fn plain(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    if text.get(..8).is_some_and(|start| start.eq_ignore_ascii_case(r"\\?\UNC\")) {
        PathBuf::from(format!(r"\\{}", &text[8..]))
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path
    }
}

pub const LONGEST_PATH: usize = 4096;

fn real(path: &Path) -> Option<PathBuf> {
    std::fs::canonicalize(path).ok().map(plain)
}

/// On Windows, only opening a path on another computer (\\server\share) sends it the user's credentials. This follows
/// the links of a path one by one and stops as soon as one leads there, without opening it. Windows has many spellings
/// for such a path, so only a drive letter counts as this computer. A path too long to be real is not opened either.
/// True means that the path must not be opened.
pub fn follow_links(path: &Path) -> (PathBuf, bool) {
    let mut current = resolve(".", &path.to_string_lossy());
    if current.as_os_str().len() > LONGEST_PATH {
        return (current, true);
    }
    if !cfg!(windows) {
        return (current, false);
    }
    for _ in 0..40 {
        current = plain(current);
        if current.as_os_str().len() > LONGEST_PATH || !re(r"^[A-Za-z]:[\\/]").is_match(&current.to_string_lossy()) {
            return (current, true);
        }
        let parts: Vec<Component> = current.components().collect();
        let mut folder = PathBuf::new();
        let mut next = None;
        for (index, part) in parts.iter().enumerate() {
            let item = folder.join(part);
            if matches!(part, Component::Normal(_)) {
                match std::fs::read_link(&item) {
                    Ok(target) => {
                        let mut full = resolve(&folder.to_string_lossy(), &plain(target).to_string_lossy());
                        full.extend(&parts[index + 1..]);
                        next = Some(full);
                        break;
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
                    Err(_) => {}
                }
            }
            folder = item;
        }
        match next {
            Some(full) => current = full,
            None => return (current, false),
        }
    }
    (current, true)
}

/// One spelling per file, whatever the link, letter case or relative path used to reach it.
pub fn canonical(path: &Path) -> String {
    let (mut existing, remote) = follow_links(path);
    let mut rest = Vec::new();
    while !remote {
        if let Some(found) = real(&existing) {
            existing = found;
            break;
        }
        let (Some(name), Some(parent)) = (existing.file_name().map(|item| item.to_owned()), existing.parent().map(Path::to_path_buf)) else { break };
        rest.push(name);
        existing = parent;
    }
    existing.extend(rest.iter().rev());
    // On macOS and Linux a file's name may contain line breaks, and other agents will read it.
    let full = clean(&existing.to_string_lossy().replace('\\', "/")).replace('\n', "?");
    if cfg!(any(windows, target_os = "macos")) {
        full.to_lowercase()
    } else {
        full
    }
}

/// Git Bash writes C:\x as /c/x.
pub fn shell_path(text: &str) -> String {
    let bytes = text.as_bytes();
    if cfg!(windows) && bytes.len() > 2 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b'/' {
        return format!("{}:{}", &text[1..2], &text[2..]);
    }
    text.to_string()
}
