// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.

use super::{is_one_of, Adapter};
use crate::engine::single;
use crate::event::{Decision, Event, Kind, Moment};
use crate::hierarchy::Who;
use crate::util::{clip, some_text, text, truthy, with, Res};
use serde_json::{json, Value};

const SHELLS: &[&str] = &["file_system.bash", "process.start"];
const WRITERS: &[&str] = &["file_system.write_file", "file_system.edit"];
const READERS: &[&str] = &["file_system.read_file", "vibe.web_search", "vibe.web_fetch"];
const SPAWNERS: &[&str] = &["agents.spawn", "subagent.spawn"];

pub const ADAPTER: Adapter = Adapter {
    platform: "mistral-vibe",
    // Fixed by the platform: a subagent cannot start another one.
    levels: || 1,
    translate,
    answer,
    warning: Some("system_message"),
    gate: |input| {
        let tool = text(input, "tool_name");
        text(input, "hook_event_name") == "pre_tool" && (is_one_of(SHELLS, tool) || is_one_of(WRITERS, tool) || is_one_of(SPAWNERS, tool) || tool.starts_with("mcp_"))
    },
};

fn translate(input: &Value) -> Res<Option<Event>> {
    let name = text(input, "hook_event_name");
    let (moment, subagent_moment) = match name {
        "pre_tool" => (Moment::Before, None),
        "post_tool" => (Moment::After, None),
        "pre_agent" => (Moment::Prompt, Some(Moment::AgentStart)),
        "post_agent" => (Moment::Stop, Some(Moment::AgentStop)),
        "session_start" => (Moment::SessionStart, None),
        "session_end" => (Moment::SessionEnd, None),
        _ => return Ok(None),
    };
    let tool = text(input, "tool_name");
    let args = &input["tool_input"];
    let mut event = Event {
        moment,
        subagent_moment,
        who: Who { platform: "mistral-vibe".into(), session: text(input, "session_id").into(), ..Who::default() },
        // A session with a parent is a subagent, unless it is a copy of another session: the core tells them apart.
        parent: some_text(input, "parent_session_id"),
        cwd: text(input, "cwd").into(),
        interactive: true,
        hook_runs: true,
        // Before a tool runs, a hook can refuse or rewrite it, but not add a message for the model.
        silent: name == "pre_tool",
        call: text(input, "tool_call_id").into(),
        tool: tool.into(),
        input: args.clone(),
        failed: text(input, "tool_status") == "failure",
        error: text(input, "tool_error").into(),
        message: text(input, "response_text").into(),
        ..Event::default()
    };
    if tool.is_empty() {
        return Ok(Some(event));
    }
    if is_one_of(SHELLS, tool) {
        let output = &input["tool_output"];
        event.kind = Kind::Shell;
        event.command = text(args, "command").into();
        event.background = tool == "process.start";
        event.failed |= truthy(output.get("returncode")) || truthy(output.get("exit_code"));
        if event.failed && event.error.is_empty() {
            event.error = clip(text(input, "tool_output_text"), 20000);
        }
    } else if is_one_of(WRITERS, tool) {
        event.kind = Kind::Write;
        event.paths = some_text(args, "file_path").or_else(|| some_text(args, "path")).into_iter().collect();
    } else if is_one_of(SPAWNERS, tool) {
        let kind = some_text(args, "config_name").unwrap_or_else(|| "generic".into());
        event.kind = Kind::Spawn;
        event.orders = single(text(args, "message"), &kind, kind != "generic");
    } else {
        event.kind = if is_one_of(READERS, tool) { Kind::Read } else if tool.starts_with("mcp_") { Kind::External } else { Kind::Internal };
    }
    Ok(Some(event))
}

fn answer(decision: &Decision, event: &Event, input: &Value) -> Option<Value> {
    if decision.block {
        return Some(json!({ "decision": "deny", "reason": decision.reason }));
    }
    match event.moment {
        Moment::Before => decision.command.as_ref().map(|command| json!({ "hook_specific_output": { "tool_input": with(&input["tool_input"], "command", command) } })),
        Moment::Stop | Moment::SessionEnd => None,
        _ => (!decision.context.is_empty()).then(|| json!({ "hook_specific_output": { "additional_context": decision.context } })),
    }
}
