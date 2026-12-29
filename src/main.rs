// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.

//! `mil-ai hook <platform>` answers a platform's hook: JSON in, JSON out. Anything else is a command for agents and people.

mod adapters;
mod cli;
mod config;
mod detect;
mod engine;
mod event;
mod hierarchy;
mod store;
mod tickets;
mod util;

use adapters::Adapter;
use config::Config;
use engine::Engine;
use event::{Decision, Event};
use serde_json::{json, Value};
use std::io::{Read, Write};
use util::{canonical, resolve, Fail, Res};

fn check(adapter: &Adapter, input: &Value) -> Res<Option<Value>> {
    let Some(mut event) = (adapter.translate)(input)? else { return Ok(None) };
    // Enough to recognize a collision; searching a huge output would keep the agent waiting.
    event.error = util::clip(&event.error, 20000);
    store::repairing(|| {
        let config = Config::load()?;
        let levels = config.levels(adapter.platform, (adapter.levels)());
        let engine = Engine::open(config, adapter.platform, levels)?;
        let event = engine.resolve(event.clone())?;
        Ok((adapter.answer)(&engine.handle(&event)?, &event, input))
    })
}

/// True when the action only corrects the file that causes the error. Without this, nobody but the user could.
fn corrects(adapter: &Adapter, input: &Value, error: &Fail) -> bool {
    let (Fail::InFile(file, _), Ok(Some(event))) = (error, (adapter.translate)(input)) else { return false };
    event.moment == event::Moment::Before && event.kind == event::Kind::Write && !event.paths.is_empty()
        && event.paths.iter().all(|item| !item.is_empty() && canonical(&resolve(&event.cwd, item)) == canonical(file))
}

/// An error of ours must never let an exclusive action through, nor stop one that touches nothing shared.
fn on_error(adapter: &Adapter, input: &Value, error: &Fail) -> Option<Value> {
    let help = match error {
        Fail::InFile(file, _) => format!("Mil-AI lets you edit {} with your file tool, if the user agrees.", file.display()),
        _ => "If this continues, the user can disable the mil-ai plugin.".into(),
    };
    let message = format!("[Mil-AI] The check failed: {error}\n{help}");
    if input.is_null() || ((adapter.gate)(input) && !corrects(adapter, input, error)) {
        let decision = Decision { block: true, reason: format!("{message}\nThe action was not run, because it may need a shared resource."), ..Decision::default() };
        return (adapter.answer)(&decision, &Event::default(), input);
    }
    match adapter.warning {
        Some(key) => Some(json!({ key: message })),
        None => {
            eprint!("{message}");
            Some(json!({}))
        }
    }
}

fn hook(adapter: &Adapter) {
    let mut raw = Vec::new();
    let read = std::io::stdin().read_to_end(&mut raw).map_err(|error| error.to_string());
    let parsed = read.and_then(|_| serde_json::from_slice::<Value>(&raw).map_err(|error| error.to_string()));
    let output = match parsed {
        Err(error) => on_error(adapter, &Value::Null, &Fail::Broken(error)),
        Ok(input) => {
            std::panic::set_hook(Box::new(|_| {}));
            match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| check(adapter, &input))) {
                Ok(Ok(output)) => output,
                Ok(Err(error)) => on_error(adapter, &input, &error),
                Err(_) => on_error(adapter, &input, &Fail::Broken("unexpected internal error".into())),
            }
        }
    };
    if let Some(output) = output {
        let _ = std::io::stdout().write_all(output.to_string().as_bytes());
    }
}

fn command(args: &[String], lines: &mut Vec<String>) -> Res<()> {
    if let Some(answer) = cli::simple(args) {
        lines.push(answer?);
        return Ok(());
    }
    let cwd = std::env::current_dir()?.to_string_lossy().into_owned();
    store::repairing(|| {
        // Outside a hook the levels are unknown, but they only matter when creating agents.
        let engine = Engine::open(Config::load()?, "", 3)?;
        cli::run(&engine, args, &cli::Context { cwd: cwd.clone(), ..cli::Context::default() }, lines)
    })
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // Grok Build may drop the arguments of a Claude Code hook.
    let name = match args.first().map(String::as_str) {
        Some("hook") => Some(args.get(1).map_or("", String::as_str)),
        None if std::env::var_os("GROK_HOOK_EVENT").is_some() => Some("grok-build"),
        _ => None,
    };
    if let Some(name) = name {
        match adapters::find(name) {
            Some(adapter) => hook(&adapter),
            None => {
                eprintln!("[Mil-AI] Unknown platform \"{name}\".");
                std::process::exit(2);
            }
        }
        return;
    }
    let mut lines = Vec::new();
    let result = command(&args, &mut lines);
    for line in &lines {
        // A reader that closed early is not an error.
        let _ = writeln!(std::io::stdout(), "{}", util::clean(line));
    }
    if let Err(error) = result {
        eprintln!("[Mil-AI] {}", util::clean(&error.to_string()));
        std::process::exit(1);
    }
}
