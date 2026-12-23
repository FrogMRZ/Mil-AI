// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.

use regex::Regex;
use serde_json::{Map, Value};
use std::fmt;
use std::path::{Component, Path, PathBuf};

/// Why something did not happen.
#[derive(Debug, Clone)]
pub enum Fail {
    /// A rule said no. The text is for whoever asked.
    Refused(String),
    /// Something broke.
    Broken(String),
}

pub type Res<T> = Result<T, Fail>;

impl fmt::Display for Fail {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Fail::Refused(text) | Fail::Broken(text) => out.write_str(text),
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

/// A pattern written in this program, which is known to be valid.
pub fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("built-in pattern")
}

pub fn clip(text: &str, length: usize) -> String {
    text.chars().take(length).collect()
}

pub fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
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

fn real(path: &Path) -> Option<PathBuf> {
    let found = std::fs::canonicalize(path).ok()?;
    let text = found.to_string_lossy();
    Some(if let Some(share) = text.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{share}"))
    } else if let Some(plain) = text.strip_prefix(r"\\?\") {
        PathBuf::from(plain)
    } else {
        found
    })
}

/// One spelling per file, whatever the link, letter case or relative path used to reach it.
pub fn canonical(path: &Path) -> String {
    let mut existing = resolve(".", &path.to_string_lossy());
    let mut rest = Vec::new();
    loop {
        if let Some(found) = real(&existing) {
            existing = found;
            break;
        }
        let (Some(name), Some(parent)) = (existing.file_name().map(|item| item.to_owned()), existing.parent().map(Path::to_path_buf)) else { break };
        rest.push(name);
        existing = parent;
    }
    existing.extend(rest.iter().rev());
    let full = existing.to_string_lossy().replace('\\', "/");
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
