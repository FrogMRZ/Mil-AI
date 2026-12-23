// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.

use crate::event::{Event, Kind};
use crate::store::{read_json, write_json, Store};
use crate::util::{broken, canonical, clip, re, resolve, shell_path, text, Res};
use regex::Regex;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

const READ_WORDS: &[&str] = &["get", "list", "read", "find", "search", "query", "status", "describe", "show", "view", "fetch", "count", "check",
    "inspect", "info", "lookup", "help", "grep", "glob", "diff", "explain", "summary", "preview", "ping", "version", "wait"];
const WRITE_WORDS: &[&str] = &["set", "create", "add", "update", "delete", "remove", "write", "edit", "run", "execute", "exec", "start", "stop", "play",
    "pause", "open", "close", "apply", "install", "uninstall", "build", "deploy", "send", "click", "type", "press", "move", "rename", "import", "export",
    "save", "load", "reload", "refresh", "clear", "reset", "restart", "launch", "kill", "manage", "modify", "insert", "drop", "upload", "publish",
    "navigate", "record", "capture", "commit", "push", "merge"];
const COLLISION: &str = r#"(?i)address already in use|EADDRINUSE|port \d+ (is )?(already )?(in use|occupied|allocated)|port is already allocated|(is|are) already in use|being used by another process|file is locked|resource (is )?busy|resource temporarily unavailable|\bEBUSY\b|database is locked|(could not|cannot|unable to|failed to) (acquire|obtain|get|create) (the |a )?[\w .'"/\\-]*lock|another (instance|process)[\w ]* (is )?(already )?running|already (being )?(open|running)"#;
const ACTION_KEYS: &[&str] = &["action", "operation", "op", "method", "mode", "command"];

#[derive(Debug, PartialEq, Clone, Copy)]
pub enum Access {
    Free,
    Exclusive,
    Unknown,
}

#[derive(Debug)]
pub struct Facts {
    pub access: Access,
    pub resources: Vec<String>,
    pub project: String,
    pub action: Option<String>,
    pub programs: Vec<String>,
}

fn words(name: &str) -> Vec<String> {
    re("([a-z0-9])([A-Z])").replace_all(name, "$1 $2").to_lowercase().split(|item: char| !item.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty()).map(str::to_string).collect()
}

/// Same folder for every worktree of a repository, so that they share queues and learned decisions.
pub fn project_root(start: &str) -> String {
    let folder = resolve(".", if start.is_empty() { "." } else { start });
    let folder = std::fs::canonicalize(&folder).unwrap_or(folder);
    for current in folder.ancestors() {
        let marker = current.join(".git");
        if marker.is_dir() {
            return canonical(current);
        }
        if marker.is_file() {
            let content = std::fs::read_to_string(&marker).unwrap_or_default();
            let main = re(r"(?m)^gitdir:\s*(.+?)\s*$").captures(&content).and_then(|part| {
                let target = resolve(&current.to_string_lossy(), &part[1]).to_string_lossy().into_owned();
                re(r"^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+[\\/]?$").captures(&target).map(|found| found[1].to_string())
            });
            return canonical(&main.map_or_else(|| current.to_path_buf(), PathBuf::from));
        }
    }
    canonical(&folder)
}

/// Splits a command line into simple commands made of words, respecting quotes.
pub fn split_shell(command: &str) -> Vec<Vec<String>> {
    let text: Vec<char> = command.chars().collect();
    let at = |index: usize| text.get(index).copied().unwrap_or(' ');
    let mut commands: Vec<Vec<String>> = vec![Vec::new()];
    let mut word: Option<String> = None;
    let mut quote = None;
    let mut i = 0;
    while i < text.len() {
        let char = text[i];
        if let Some(open) = quote {
            if char == open { quote = None } else { word.get_or_insert_with(String::new).push(char) }
        } else if char == '\'' || char == '"' {
            quote = Some(char);
            word.get_or_insert_with(String::new);
        } else if ";\n|&".contains(char) {
            if char == '&' && ((i > 0 && at(i - 1) == '>') || at(i + 1) == '>') {
                word.get_or_insert_with(String::new).push(char);
            } else {
                commands.last_mut().expect("never empty").extend(word.take());
                commands.push(Vec::new());
            }
        } else if char.is_whitespace() {
            commands.last_mut().expect("never empty").extend(word.take());
        } else if char == '>' {
            // "2>file" and "&>file": the first part is a stream, not an argument.
            let stream = word.as_ref().is_some_and(|item| item.len() == 1 && (item == "&" || item == "*" || item.as_bytes()[0].is_ascii_digit()));
            let previous = word.take();
            if !stream {
                commands.last_mut().expect("never empty").extend(previous);
            }
            if at(i + 1) == '>' {
                i += 1;
            }
            if at(i + 1) == '&' {
                word = Some(">&".into());
                i += 1;
            } else {
                commands.last_mut().expect("never empty").push(">".into());
            }
        } else {
            word.get_or_insert_with(String::new).push(char);
        }
        i += 1;
    }
    commands.last_mut().expect("never empty").extend(word);
    commands.retain(|item| !item.is_empty());
    commands
}

fn device(part: &str) -> Option<String> {
    let name = part.strip_prefix(r"\\.\").unwrap_or(part).to_lowercase();
    if re(r"^com[0-9]+$").is_match(&name) {
        return Some(name);
    }
    let rest = name.strip_prefix("/dev/")?;
    let ordinary = rest == "tty" || ["null", "std", "zero", "random", "urandom", "fd"].iter().any(|item| rest.starts_with(item));
    (!ordinary && re(r"^[a-z0-9_./-]+$").is_match(rest)).then_some(name)
}

/// What a shell command visibly occupies: files it writes, ports, devices, lock files. Then the programs it runs.
pub fn shell_resources(command: &str, cwd: &str) -> (Vec<String>, Vec<String>) {
    let mut found: Vec<String> = Vec::new();
    let mut programs = Vec::new();
    let mut add = |item: String| if !found.contains(&item) { found.push(item) };
    let not_a_file = re(r"(?i)[$`*?{}()]|^(-|/dev/(null|stdout|stderr|tty)$|nul$|&)");
    let file = |name: Option<&String>| name.filter(|item| !item.is_empty() && !not_a_file.is_match(item)).map(|item| format!("file:{}", canonical(&resolve(cwd, &shell_path(item)))));
    let port = re(r"(?i)^--?port(?:[=:]([0-9]{2,5}))?$");
    let number = re("^[0-9]{2,5}$");
    for mut parts in split_shell(command) {
        while parts.first().is_some_and(|item| re(r"^[A-Za-z_]\w*=").is_match(item)) {
            if let Some(value) = parts.remove(0).strip_prefix("PORT=").filter(|value| number.is_match(value)) {
                add(format!("port:{value}"));
            }
        }
        let Some(first) = parts.first() else { continue };
        let program = first.replace('\\', "/").trim_end_matches('/').rsplit('/').next().unwrap_or("").to_string();
        let program = re(r"(?i)\.(exe|cmd|bat|ps1|sh)$").replace(&program, "").to_lowercase();
        let mut args: Vec<&String> = Vec::new();
        if first == ">" {
            file(parts.get(1)).into_iter().for_each(&mut add);
        }
        let mut i = 1;
        while i < parts.len() {
            let part = &parts[i];
            i += 1;
            if part == ">" {
                file(parts.get(i)).into_iter().for_each(&mut add);
                i += 1;
                continue;
            }
            args.push(part);
            if let Some(hit) = port.captures(part) {
                let value = hit.get(1).map(|item| item.as_str()).or_else(|| parts.get(i).map(String::as_str).filter(|next| number.is_match(next)));
                value.map(|item| format!("port:{item}")).into_iter().for_each(&mut add);
            }
            device(part).map(|item| format!("device:{item}")).into_iter().for_each(&mut add);
            let reader = READ_WORDS.contains(&program.as_str()) || ["cat", "ls", "head", "tail", "less", "stat", "test"].contains(&program.as_str());
            if re(r"(?i)\.(lock|pid)$").is_match(part) && !reader {
                file(Some(part)).into_iter().for_each(&mut add);
            }
        }
        let names: Vec<&String> = args.iter().copied().filter(|item| !item.starts_with('-')).collect();
        match program.as_str() {
            "tee" | "touch" | "rm" | "truncate" | "mv" | "remove-item" | "move-item" => names.iter().filter_map(|item| file(Some(item))).for_each(&mut add),
            "cp" | "copy-item" => file(names.last().copied()).into_iter().for_each(&mut add),
            "out-file" | "set-content" | "add-content" | "clear-content" | "new-item" => file(names.first().copied()).into_iter().for_each(&mut add),
            "sed" if args.iter().any(|item| re("^(-[a-z]*i|--in-place)").is_match(item)) => file(names.last().copied()).into_iter().for_each(&mut add),
            _ => {}
        }
        if !["cd", "echo", "export", "set", "true", "false", "exit"].contains(&program.as_str()) {
            let sub = names.first().filter(|item| re(r"^[A-Za-z0-9_.@:/\\-]{1,80}$").is_match(item)).map_or(String::new(), |item| format!(" {item}"));
            programs.push(format!("shell:{program}{sub}"));
        }
    }
    (found, programs)
}

fn action_of(input: &Value) -> Option<String> {
    let short = re(r"^[A-Za-z0-9_. -]{1,40}$");
    input.as_object()?.iter().find_map(|(name, value)| value.as_str().filter(|item| ACTION_KEYS.contains(&name.to_lowercase().as_str()) && short.is_match(item)).map(str::to_string))
}

pub fn tool_key(tool: &str, action: Option<&str>) -> String {
    action.map_or_else(|| tool.to_string(), |item| format!("{tool}#{}", item.to_lowercase()))
}

fn matches_rule(rule: &Value, event: &Event, project: &str, action: Option<&str>) -> Res<bool> {
    let test = |name: &str, value: Option<&str>| -> Res<bool> {
        let Some(pattern) = rule.get(name).and_then(Value::as_str) else { return Ok(true) };
        match Regex::new(&format!("(?i){pattern}")) {
            Ok(pattern) => Ok(value.is_some_and(|item| pattern.is_match(item))),
            Err(_) => broken(format!("A rule in rules.json has a \"{name}\" that is not a valid expression: {pattern}")),
        }
    };
    let command = (event.kind == Kind::Shell).then_some(event.command.as_str());
    if !(test("tool", Some(&event.tool))? && test("action", action)? && test("command", command)? && test("project", Some(project))?) {
        return Ok(false);
    }
    if rule.get("path").is_some_and(Value::is_string) {
        let mut hit = false;
        for path in &event.paths {
            hit |= test("path", Some(&path.replace('\\', "/")))?;
        }
        if !hit {
            return Ok(false);
        }
    }
    Ok(["tool", "action", "command", "path"].iter().any(|name| rule.get(name).is_some_and(Value::is_string)))
}

pub fn resource_id(name: &str, project: &str, scope: Option<&str>) -> String {
    if let Some(path) = name.strip_prefix("file:") {
        return format!("file:{}", canonical(Path::new(path)));
    }
    if name.starts_with("port:") || name.starts_with("device:") {
        return name.to_lowercase();
    }
    let plain = name.strip_prefix("app:").unwrap_or(name).to_lowercase();
    if scope == Some("machine") || plain.contains('@') { format!("app:{plain}") } else { format!("app:{plain}@{project}") }
}

pub fn learned(project: &str) -> Res<Value> {
    Ok(read_json("decisions.json")?.get(project).cloned().unwrap_or_else(|| json!({})))
}

/// Decides whether an action is free or exclusive, without calling a model.
/// Order: user rules, learned decisions, general rules on the type of action.
pub fn classify(event: &Event) -> Res<Facts> {
    let project = project_root(event.folder());
    let action = if event.kind == Kind::External { action_of(&event.input) } else { None };
    let result = |access, resources: Vec<String>, programs: Vec<String>| Ok(Facts { access, resources, project: project.clone(), action: action.clone(), programs });
    let resource_of = |item: &Value| text(item, "resource").to_string();

    let rules = read_json("rules.json")?;
    for rule in rules.get("rules").and_then(Value::as_array).into_iter().flatten() {
        if !matches_rule(rule, event, &project, action.as_deref())? {
            continue;
        }
        return match (text(rule, "access"), text(rule, "resource")) {
            ("free", _) => result(Access::Free, vec![], vec![]),
            ("exclusive", name) if !name.is_empty() => result(Access::Exclusive, vec![resource_id(name, &project, rule.get("scope").and_then(Value::as_str))], vec![]),
            _ => broken(format!("A rule in rules.json needs \"access\": \"free\", or \"access\": \"exclusive\" with a \"resource\": {rule}")),
        };
    }
    match event.kind {
        Kind::Write => {
            let files = event.paths.iter().filter(|item| !item.is_empty()).map(|item| format!("file:{}", canonical(&resolve(&event.cwd, item)))).collect();
            return result(Access::Exclusive, files, vec![]);
        }
        Kind::Shell | Kind::External => {}
        _ => return result(Access::Free, vec![], vec![]),
    }
    let known = learned(&project)?;
    if event.kind == Kind::Shell {
        let (mut all, programs) = shell_resources(&event.command, &event.cwd);
        for item in programs.iter().filter_map(|name| known.get(name)).filter(|item| text(item, "access") == "exclusive") {
            if !all.contains(&resource_of(item)) {
                all.push(resource_of(item));
            }
        }
        return result(if all.is_empty() { Access::Free } else { Access::Exclusive }, all, programs);
    }
    if let Some(item) = known.get(tool_key(&event.tool, action.as_deref())).or_else(|| known.get(&event.tool)) {
        return if text(item, "access") == "exclusive" { result(Access::Exclusive, vec![resource_of(item)], vec![]) } else { result(Access::Free, vec![], vec![]) };
    }
    let spoken = words(action.as_deref().unwrap_or_else(|| event.tool.rsplit("__").next().unwrap_or("")));
    let has = |list: &[&str]| spoken.iter().any(|word| list.contains(&word.as_str()));
    result(if has(READ_WORDS) && !has(WRITE_WORDS) { Access::Free } else { Access::Unknown }, vec![], vec![])
}

/// Decisions live in a readable file. The caller must hold the register's write lock.
pub fn decide(store: &Store, project: &str, key: &str, mut decision: Value) -> Res<()> {
    decision["at"] = Value::String(store.iso(store.now())?);
    let mut all = read_json("decisions.json")?;
    if !all.get(project).is_some_and(Value::is_object) {
        all[project] = json!({});
    }
    all[project][key] = decision;
    write_json("decisions.json", &all)
}

/// Turns a collision error into a proposal, applied until somebody corrects it.
pub fn learn_collision(store: &Store, event: &Event, by: &str) -> Res<Vec<(String, String)>> {
    let Some(hit) = re(COLLISION).find(&event.error) else { return Ok(vec![]) };
    let reason = format!("collision: {}", clip(hit.as_str().trim(), 120));
    let facts = classify(event)?;
    let known = learned(&facts.project)?;
    let key = match event.kind {
        Kind::Shell => facts.programs.last().cloned(),
        Kind::External => Some(tool_key(&event.tool, facts.action.as_deref())),
        _ => None,
    };
    let Some(key) = key.filter(|key| known.get(key).is_none_or(|item| text(item, "access") != "exclusive")) else { return Ok(vec![]) };
    let port = re(r"(?i)port ([0-9]{2,5})|:([0-9]{2,5})\b").captures(&event.error).and_then(|part| part.get(1).or(part.get(2)).map(|item| item.as_str().to_string()));
    let name = if event.kind == Kind::Shell { key[6..].split(' ').next().unwrap_or("") } else { event.tool.split("__").nth(1).unwrap_or(&event.tool) };
    let resource = port.map_or_else(|| resource_id(name, &facts.project, None), |number| format!("port:{number}"));
    decide(store, &facts.project, &key, json!({ "access": "exclusive", "resource": resource, "reason": reason, "source": "proposed after a collision", "by": by }))?;
    Ok(vec![(key, resource)])
}
