// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.

//! Each platform described in its own words. An adapter only translates: every rule is in the core.

mod antigravity;
mod claude_code;
mod codex;
mod gemini_cli;
mod grok_build;
mod mistral_vibe;

use crate::event::{Decision, Event};
use crate::util::Res;
use serde_json::{json, Value};

pub struct Adapter {
    /// Its name in the register.
    pub platform: &'static str,
    /// Layers of subagents available below the main conversation.
    pub levels: fn() -> i64,
    /// The platform's message as a common event, or None when it is of no interest.
    pub translate: fn(&Value) -> Res<Option<Event>>,
    /// The core's decision as the platform expects it.
    pub answer: fn(&Decision, &Event, &Value) -> Option<Value>,
    /// The key that shows a warning to the user, where one exists.
    pub warning: Option<&'static str>,
    /// Whether the message asks permission for an action that may need a shared resource.
    pub gate: fn(&Value) -> bool,
}

pub fn find(name: &str) -> Option<Adapter> {
    // Grok Build reads Claude Code plugins, so it calls us with Claude Code's command.
    if std::env::var("GROK_HOOK_EVENT").is_ok_and(|value| !value.is_empty()) {
        return Some(grok_build::ADAPTER);
    }
    [claude_code::ADAPTER, codex::ADAPTER, antigravity::ADAPTER, grok_build::ADAPTER, mistral_vibe::ADAPTER, gemini_cli::ADAPTER]
        .into_iter().find(|adapter| adapter.platform == name)
}

/// A number of levels set by the user in an environment variable.
fn levels_from(variable: &str, fallback: i64) -> i64 {
    std::env::var(variable).ok().and_then(|value| value.parse().ok()).filter(|value| *value >= 0).unwrap_or(fallback)
}

fn is_one_of(list: &[&str], name: &str) -> bool {
    list.contains(&name)
}

/// The answer shared by the platforms that follow Claude Code's format.
fn specific(event_name: &str, pairs: Vec<(&str, Value)>) -> Option<Value> {
    if pairs.is_empty() {
        return None;
    }
    let mut output = json!({ "hookEventName": event_name });
    for (key, value) in pairs {
        output[key] = value;
    }
    Some(json!({ "hookSpecificOutput": output }))
}
