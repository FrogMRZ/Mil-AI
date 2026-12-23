// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.

use super::{is_one_of, specific, Adapter};
use crate::event::{Decision, Event, Kind, Moment};
use crate::hierarchy::{Order, Who};
use crate::util::{clip, re, some_text, text, with, Res};
use serde_json::{json, Value};
use std::path::PathBuf;

const WORK_TYPES: &[&str] = &["default", "worker"];

pub const ADAPTER: Adapter = Adapter {
    platform: "codex",
    levels,
    translate,
    answer,
    warning: Some("systemMessage"),
    gate: |input| {
        let tool = text(input, "tool_name");
        text(input, "hook_event_name") == "PreToolUse" && (is_one_of(&["Bash", "apply_patch"], tool) || tool.starts_with("mcp__") || tool.ends_with("spawn_agent"))
    },
};

/// One layer unless config.toml says otherwise. The newer multi-agent system has no fixed limit, but does not report it.
fn levels() -> i64 {
    let set = |name: &str| std::env::var(name).ok().filter(|value| !value.is_empty()).map(PathBuf::from);
    let folder = set("CODEX_HOME").or_else(|| set(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(|home| home.join(".codex")));
    let content = folder.and_then(|folder| std::fs::read_to_string(folder.join("config.toml")).ok()).unwrap_or_default();
    let mut section = String::new();
    for line in content.lines().map(str::trim) {
        if line.starts_with('[') {
            section = line.to_string();
        } else if let Some((name, value)) = line.split_once('=') {
            let name = name.trim();
            if (section == "[agents]" && name == "max_depth") || (section.is_empty() && name == "agents.max_depth") {
                if let Ok(depth) = value.split('#').next().unwrap_or("").trim().parse() {
                    return depth;
                }
            }
        }
    }
    1
}

fn translate(input: &Value) -> Res<Option<Event>> {
    let moment = match text(input, "hook_event_name") {
        "PreToolUse" => Moment::Before,
        "PostToolUse" => Moment::After,
        "SubagentStart" => Moment::AgentStart,
        "SubagentStop" => Moment::AgentStop,
        "SessionStart" => Moment::SessionStart,
        "SessionEnd" => Moment::SessionEnd,
        "UserPromptSubmit" => Moment::Prompt,
        "Stop" | "Interrupt" => Moment::Stop,
        _ => return Ok(None),
    };
    let tool = text(input, "tool_name");
    let args = &input["tool_input"];
    let response = &input["tool_response"];
    let mut event = Event {
        moment,
        who: Who { platform: "codex".into(), session: text(input, "session_id").into(), agent: some_text(input, "agent_id"), agent_type: some_text(input, "agent_type") },
        cwd: text(input, "cwd").into(),
        interactive: true,
        hook_runs: true,
        call: text(input, "tool_use_id").into(),
        tool: tool.into(),
        input: args.clone(),
        message: text(input, "last_assistant_message").into(),
        ..Event::default()
    };
    if tool.is_empty() {
        return Ok(Some(event));
    }
    if tool == "Bash" {
        // Codex reports no separate failure event: the output itself is searched for signs of a collision.
        let output = response.as_str().map_or_else(|| response.to_string(), str::to_string);
        event.kind = Kind::Shell;
        event.command = text(args, "command").into();
        event.failed = re(r#"(?i)exit(?:ed with)? code:? [1-9]|"exit_code":\s*[1-9]"#).is_match(&output);
        event.error = if event.failed { clip(&output, 20000) } else { String::new() };
    } else if tool == "apply_patch" {
        event.kind = Kind::Write;
        event.paths = re(r"(?m)^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+?)\s*$").captures_iter(text(args, "command")).map(|part| part[1].to_string()).collect();
    } else if tool.ends_with("spawn_agent") {
        let kind = some_text(args, "agent_type").unwrap_or_else(|| "default".into());
        let prompt = some_text(args, "message").unwrap_or_else(|| args["items"].as_array().into_iter().flatten().map(|item| text(item, "text")).collect::<Vec<_>>().join("\n"));
        // With a task name, the message reaches hooks encrypted.
        let opaque = !text(args, "task_name").is_empty() && !re(r"(?m)^\W*RANK\W*:").is_match(&prompt);
        event.kind = Kind::Spawn;
        event.spawned = some_text(response, "agent_id");
        event.orders = vec![Order { prompt, service: !is_one_of(WORK_TYPES, &kind), agent_type: Some(kind), opaque, name: text(args, "task_name").into() }];
    } else {
        event.kind = if tool.starts_with("mcp__") { Kind::External } else { Kind::Internal };
    }
    Ok(Some(event))
}

fn answer(decision: &Decision, _: &Event, input: &Value) -> Option<Value> {
    let name = some_text(input, "hook_event_name").unwrap_or_else(|| "PreToolUse".into());
    match name.as_str() {
        "SubagentStop" => return decision.block.then(|| json!({ "decision": "block", "reason": decision.reason })),
        "SessionEnd" | "Stop" | "Interrupt" => return None,
        _ => {}
    }
    let mut pairs = Vec::new();
    if decision.block {
        pairs.extend([("permissionDecision", json!("deny")), ("permissionDecisionReason", json!(decision.reason))]);
    } else {
        // Codex accepts "allow" only together with a rewritten command.
        if let Some(command) = &decision.command {
            pairs.extend([("permissionDecision", json!("allow")), ("updatedInput", with(&input["tool_input"], "command", command))]);
        }
        if !decision.context.is_empty() {
            pairs.push(("additionalContext", json!(decision.context)));
        }
    }
    specific(&name, pairs)
}
