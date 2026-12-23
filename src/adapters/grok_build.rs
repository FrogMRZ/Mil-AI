// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.

//! Grok Build reads Claude Code plugins, so it uses the same package.

use super::{is_one_of, levels_from, specific, Adapter};
use crate::engine::single;
use crate::event::{Decision, Event, Kind, Moment};
use crate::hierarchy::Who;
use crate::util::{broken, re, some_text, text, truthy, with, Res};
use serde_json::{json, Value};

const SHELLS: &[&str] = &["run_terminal_command", "Bash"];
const WRITERS: &[&str] = &["write", "search_replace", "hashline_edit"];
const READERS: &[&str] = &["read_file", "hashline_read", "grep", "hashline_grep", "list_dir", "lsp", "web_search", "web_fetch"];
const SPAWNERS: &[&str] = &["spawn_subagent", "task"];

pub const ADAPTER: Adapter = Adapter {
    platform: "grok-build",
    // One layer unless the user changed it.
    levels: || levels_from("GROK_SUBAGENTS_MAX_DEPTH", 1),
    translate,
    answer,
    warning: Some("systemMessage"),
    gate: |input| {
        let tool = either(input, "toolName", "tool_name");
        moment(input) == Some(Moment::Before) && (is_one_of(SHELLS, tool) || is_one_of(WRITERS, tool) || is_one_of(SPAWNERS, tool) || tool.contains("__"))
    },
};

fn either<'a>(input: &'a Value, camel: &str, snake: &str) -> &'a str {
    Some(text(input, camel)).filter(|value| !value.is_empty()).unwrap_or_else(|| text(input, snake))
}

fn moment(input: &Value) -> Option<Moment> {
    Some(match either(input, "hookEventName", "hook_event_name").replace('_', "").to_lowercase().as_str() {
        "pretooluse" => Moment::Before,
        "posttooluse" | "posttoolusefailure" => Moment::After,
        "permissiondenied" => Moment::Batch,
        "subagentstart" => Moment::AgentStart,
        "subagentstop" => Moment::AgentStop,
        "sessionstart" => Moment::SessionStart,
        "sessionend" => Moment::SessionEnd,
        "userpromptsubmit" => Moment::Prompt,
        "stop" => Moment::Stop,
        _ => return None,
    })
}

fn arguments(input: &Value) -> &Value {
    input.get("toolInput").unwrap_or(&input["tool_input"])
}

/// Very long arguments arrive cut, as plain text.
fn field(args: &Value, names: &[&str]) -> Option<String> {
    match args.as_str() {
        Some(cut) => {
            let found = re(&format!(r#""(?:{})"\s*:\s*("(?:[^"\\]|\\.)*")"#, names.join("|"))).captures(cut)?;
            serde_json::from_str(&found[1]).ok()
        }
        None => names.iter().find_map(|name| args.get(name).and_then(Value::as_str).map(str::to_string)),
    }
}

fn translate(input: &Value) -> Res<Option<Event>> {
    let Some(moment) = moment(input) else { return Ok(None) };
    let session = either(input, "sessionId", "session_id");
    let tool = either(input, "toolName", "tool_name");
    let args = arguments(input);
    let call = either(input, "toolUseId", "tool_use_id");
    let subagent = some_text(input, "subagentId");
    let kind_of_agent = some_text(input, "subagentType");
    // A subagent is a session of its own, whose id is the subagent's id: the core knows which session started it.
    let inside = subagent.is_none() && kind_of_agent.is_some();
    let child = (inside || moment == Moment::AgentStop).then(|| subagent.clone().unwrap_or_else(|| session.to_string()));
    let mut event = Event {
        moment,
        who: Who { platform: "grok-build".into(), session: session.into(), agent: subagent, agent_type: kind_of_agent },
        child,
        cwd: text(input, "cwd").into(),
        project: text(input, "workspaceRoot").into(),
        interactive: true,
        hook_runs: true,
        introduce: true,
        silent: moment != Moment::Before,
        call: call.into(),
        calls: vec![call.to_string()],
        tool: tool.into(),
        input: args.clone(),
        failed: input.get("error").is_some_and(|error| !error.is_null()) && moment == Moment::After,
        error: text(input, "error").into(),
        message: text(input, "lastAssistantMessage").into(),
        ..Event::default()
    };
    if tool.is_empty() || moment == Moment::Batch {
        return Ok(Some(event));
    }
    if is_one_of(SHELLS, tool) {
        let Some(command) = field(args, &["command"]) else { return broken("The command is too long to be checked. Put it in a script file and run that.") };
        event.kind = Kind::Shell;
        event.command = command;
        event.background = truthy(input.get("isBackgrounded"));
    } else if is_one_of(WRITERS, tool) {
        let Some(file) = field(args, &["file_path", "path", "target_file"]).filter(|file| !file.is_empty()) else { return broken(format!("Grok Build did not say which file {tool} changes.")) };
        event.kind = Kind::Write;
        event.paths = vec![file];
    } else if is_one_of(SPAWNERS, tool) {
        if args.is_string() {
            return broken("The order is too long to be checked. Put the details in a file and name it in CONTEXT.");
        }
        let kind = some_text(args, "subagent_type").unwrap_or_else(|| "general-purpose".into());
        event.kind = Kind::Spawn;
        event.orders = single(text(args, "prompt"), &kind, kind != "general-purpose");
    } else {
        event.kind = if is_one_of(READERS, tool) { Kind::Read } else if tool.contains("__") { Kind::External } else { Kind::Internal };
    }
    Ok(Some(event))
}

fn answer(decision: &Decision, event: &Event, input: &Value) -> Option<Value> {
    match event.moment {
        Moment::AgentStop => return decision.block.then(|| json!({ "decision": "block", "reason": decision.reason })),
        Moment::Before if decision.block => return Some(json!({ "decision": "deny", "reason": decision.reason })),
        Moment::Before => {}
        _ => return None,
    }
    let mut pairs = Vec::new();
    if let Some(command) = &decision.command {
        pairs.extend([("permissionDecision", json!("allow")), ("updatedInput", with(arguments(input), "command", command))]);
    }
    if !decision.context.is_empty() {
        pairs.push(("additionalContext", json!(decision.context)));
    }
    specific("PreToolUse", pairs)
}
