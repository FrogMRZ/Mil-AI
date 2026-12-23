// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.

use super::{is_one_of, levels_from, specific, Adapter};
use crate::engine::single;
use crate::event::{Decision, Event, Kind, Moment};
use crate::hierarchy::Who;
use crate::util::{some_text, text, truthy, Res};
use serde_json::{json, Value};

const SHELLS: &[&str] = &["Bash", "PowerShell", "Monitor"];
const WRITERS: &[&str] = &["Write", "Edit", "MultiEdit", "NotebookEdit"];
const READERS: &[&str] = &["Read", "Grep", "Glob", "LSP", "WebFetch", "WebSearch"];
const SPAWNERS: &[&str] = &["Agent", "Task"];
/// Agent types used for general work: they need a complete order. Any other type is a service agent.
const WORK_TYPES: &[&str] = &["general-purpose", "claude", "fork"];

pub const ADAPTER: Adapter = Adapter {
    platform: "claude-code",
    // Three unless the user changed it.
    levels: || levels_from("CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH", 3),
    translate,
    answer,
    warning: Some("systemMessage"),
    gate: |input| {
        let tool = text(input, "tool_name");
        text(input, "hook_event_name") == "PreToolUse" && (is_one_of(SHELLS, tool) || is_one_of(WRITERS, tool) || is_one_of(SPAWNERS, tool) || tool.starts_with("mcp__"))
    },
};

fn translate(input: &Value) -> Res<Option<Event>> {
    let name = text(input, "hook_event_name");
    let moment = match name {
        "PreToolUse" => Moment::Before,
        "PostToolUse" | "PostToolUseFailure" => Moment::After,
        "PostToolBatch" | "PermissionDenied" => Moment::Batch,
        "SubagentStart" => Moment::AgentStart,
        "SubagentStop" => Moment::AgentStop,
        "SessionStart" => Moment::SessionStart,
        "SessionEnd" => Moment::SessionEnd,
        "UserPromptSubmit" => Moment::Prompt,
        "Stop" => Moment::Stop,
        _ => return Ok(None),
    };
    let tool = text(input, "tool_name");
    let args = &input["tool_input"];
    let response = &input["tool_response"];
    let call = text(input, "tool_use_id");
    let mut event = Event {
        moment,
        // The main conversation may carry an agent type too, but only subagents have an id.
        who: Who { platform: "claude-code".into(), session: text(input, "session_id").into(), agent: some_text(input, "agent_id"), agent_type: some_text(input, "agent_type") },
        cwd: text(input, "cwd").into(),
        project: std::env::var("CLAUDE_PROJECT_DIR").unwrap_or_default(),
        interactive: !std::env::var("CLAUDE_CODE_ENTRYPOINT").unwrap_or_default().starts_with("sdk-"),
        call: call.into(),
        calls: match input["tool_calls"].as_array() {
            Some(calls) => calls.iter().map(|item| text(item, "tool_use_id").to_string()).collect(),
            None => vec![call.to_string()],
        },
        tool: tool.into(),
        input: args.clone(),
        failed: name == "PostToolUseFailure",
        error: text(input, "error").into(),
        message: text(input, "last_assistant_message").into(),
        ..Event::default()
    };
    if tool.is_empty() || moment == Moment::Batch {
        return Ok(Some(event));
    }
    if is_one_of(SHELLS, tool) {
        event.kind = Kind::Shell;
        event.command = text(args, "command").into();
        event.background = tool == "Monitor" || truthy(args.get("run_in_background")) || truthy(response.get("backgroundTaskId"));
    } else if is_one_of(WRITERS, tool) {
        event.kind = Kind::Write;
        event.paths = some_text(args, "file_path").or_else(|| some_text(args, "notebook_path")).into_iter().collect();
    } else if is_one_of(SPAWNERS, tool) {
        let kind = some_text(args, "subagent_type").unwrap_or_else(|| "general-purpose".into());
        event.kind = Kind::Spawn;
        event.orders = single(text(args, "prompt"), &kind, !is_one_of(WORK_TYPES, &kind));
        event.spawned = some_text(response, "agentId");
    } else if tool == "SubagentHandback" {
        event.kind = Kind::Handback;
        event.message = text(args, "message").into();
    } else {
        event.kind = if is_one_of(READERS, tool) { Kind::Read } else if tool.starts_with("mcp__") { Kind::External } else { Kind::Internal };
    }
    Ok(Some(event))
}

fn answer(decision: &Decision, _: &Event, input: &Value) -> Option<Value> {
    let name = some_text(input, "hook_event_name").unwrap_or_else(|| "PreToolUse".into());
    match name.as_str() {
        "SubagentStop" => return decision.block.then(|| json!({ "decision": "block", "reason": decision.reason })),
        "SessionEnd" | "Stop" | "PermissionDenied" => return None,
        _ => {}
    }
    let mut pairs = Vec::new();
    if decision.block {
        pairs.extend([("permissionDecision", json!("deny")), ("permissionDecisionReason", json!(decision.reason))]);
    } else {
        if decision.approve {
            pairs.extend([("permissionDecision", json!("allow")), ("permissionDecisionReason", json!("Mil-AI's own command"))]);
        }
        if !decision.context.is_empty() {
            pairs.push(("additionalContext", json!(decision.context)));
        }
    }
    specific(&name, pairs)
}
